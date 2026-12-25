# Guide

The API guide for `@thomasfosterau/effect-parse`. Each export's doc comment is the reference; [ARCHITECTURE.md](ARCHITECTURE.md) explains how it fits together. The examples here are run by `test/guide.test.ts`.

effect-parse keeps the core model of nom and winnow: small parsers composed into larger ones; `Backtrack` / `Cut` / `Incomplete` error modes; one set of parsers for both complete and streaming input; text, bytes, bits and token streams. On top of that it follows Effect's conventions: pipeable, dual combinators; generator syntax with `Parser.gen`; typed user errors in the `E` channel and `ParseError` as a `Schema.TaggedError`; `Context` services in the `R` channel; and `Option`, `Result`, `Effect`, `Stream` and `Schema` integration.

```ts
import { Ascii, Parser, Token } from "@thomasfosterau/effect-parse"

const point = Parser.gen(function* () {
  yield* Token.literal("(")
  const x = yield* Ascii.decInt
  yield* Token.literal(",")
  const y = yield* Ascii.decInt
  yield* Token.literal(")")
  return { x, y }
})

Parser.parse(point, "(1,-2)")
// Result.succeed({ x: 1, y: -2 })

Parser.parse(point, "(1;-2)")
// Result.fail(ParseError):
//   Parse error at line 1, column 3:
//   1 | (1;-2)
//     |   ^
//   expected digit or ",", found ";"
```

Every module is available from the root entry as a namespace, and also on its own subpath (`@thomasfosterau/effect-parse/Parser`, `…/Ascii`, and so on).

## Contents

- [The `Parser` type](#the-parser-type)
- [Writing parsers](#writing-parsers)
- [Tokens, comments and layout](#tokens-comments-and-layout)
- [Running parsers](#running-parsers)
- [Compiled parsers](#compiled-parsers)
- [Describing and checking grammars](#describing-and-checking-grammars)
- [Errors](#errors)
- [Streaming and partial input](#streaming-and-partial-input)
- [Services](#services)
- [Parsers from schemas](#parsers-from-schemas)
- [Binary codecs](#binary-codecs)
- [Unicode text and encodings](#unicode-text-and-encodings)
- [Syntax trees and incremental parsing](#syntax-trees-and-incremental-parsing)
- [Markdown](#markdown)
- [Modules](#modules)
- [Coming from nom or winnow](#coming-from-nom-or-winnow)
- [Examples](#examples)

## The `Parser` type

```ts
interface Parser<A, E = never, R = never, I extends Input = string>
```

| Parameter | Meaning                                                                  |
| --------- | ------------------------------------------------------------------------ |
| `A`       | the value produced                                                       |
| `E`       | the type of user errors (see [Errors](#errors)); `never` for pure syntax |
| `R`       | the services required (see [Services](#services))                        |
| `I`       | the input: `string` (the default), `Uint8Array`, or `ReadonlyArray<T>`   |

Like winnow, a parser is a function over a mutable cursor. Failing is cheap, and backtracking means resetting an offset. String tokens are Unicode code points, `Uint8Array` tokens are bytes, and array tokens are elements, which is useful for parsing the output of a lexer.

## Writing parsers

There are three styles, and they mix freely.

**Combinators**, data-first or piped:

```ts
import { Ascii, Parser, Token } from "@thomasfosterau/effect-parse"

const keyValue = Parser.separatedPair(
  Ascii.alpha1,
  Parser.delimited(Ascii.space0, Token.literal("="), Ascii.space0),
  Ascii.decInt
)

const list = Parser.separated(Ascii.decInt, Token.literal(",")).pipe(
  Parser.map((ns) => ns.reduce((a, b) => a + b, 0)),
  Parser.context("list")
)
```

**Generators**, like `Effect.gen`:

```ts
const header = Parser.gen(function* () {
  const name = yield* Token.takeWhile(Ascii.isAlphanumeric, { min: 1 })
  yield* Token.literal(": ")
  const value = yield* Ascii.tillLineEnding
  yield* Ascii.lineEnding
  return { name, value }
})
```

The generator body runs on every parse, so parsers created inside it, like `Token.literal(": ")` above, are rebuilt on every run. That is fine for most grammars, but on a hot path (a tokenizer, or a `gen` inside a `repeat`) build them once, outside the body, and `yield*` those:

```ts
const colon = Token.literal(": ")
const name = Token.takeWhile(Ascii.isAlphanumeric, { min: 1 })

const header = Parser.gen(function* () {
  const n = yield* name
  yield* colon
  const value = yield* Ascii.tillLineEnding
  yield* Ascii.lineEnding
  return { name: n, value }
})
```

**Records, tuples and Do notation**:

```ts
const version = Parser.struct({
  major: Ascii.decUint,
  minor: Parser.preceded(Token.literal("."), Ascii.decUint)
})

const range = Parser.Do.pipe(
  Parser.bind("start", () => Ascii.decUint),
  Parser.zipLeft(Token.literal("..")),
  Parser.bind("end", () => Ascii.decUint)
)
```

Recursive grammars use `Parser.suspend`:

```ts
type Tree = ReadonlyArray<Tree>
const tree: Parser.Parser<Tree> = Parser.delimited(
  Token.literal("["),
  Parser.separated(
    Parser.suspend(() => tree),
    Token.literal(",")
  ),
  Token.literal("]")
)
```

Each level of nesting uses some of the JavaScript call stack, so input nested a few thousand levels deep exhausts it. The runners catch the overflow and fail with a `ParseError` of kind `"TooDeep"` at the offset reached, so untrusted input can't make them throw. Grammars that must accept deeper nesting need a non-recursive formulation.

**Left recursion.** A grammar often defines a left-associative operator or a chain of postfixes by a rule that starts with itself, as in `expr = expr "-" term | term`. Written with `Parser.suspend`, that recurses without reading anything, and fails with a `ParseError` of kind `"LeftRecursion"` that names the parsers in the loop. `Parser.rule` parses it as written:

```ts
type Access = string | { readonly object: Access; readonly key: Access }
const access: Parser.Parser<Access> = Parser.rule("access", () =>
  Parser.alt(
    Parser.separatedPair(access, Token.literal("."), Ascii.alpha1).pipe(
      Parser.map(([object, key]) => ({ object, key }))
    ),
    Parser.seq(access, Parser.delimited(Token.literal("["), access, Token.literal("]"))).pipe(
      Parser.map(([object, key]) => ({ object, key }))
    ),
    Ascii.alpha1
  )
)

Parser.parseSync(access, "a.b[c]") // { object: { object: "a", key: "b" }, key: "c" }
```

The rule matches once without its left-recursive alternatives, then again with that match in place of the reference to itself, for as long as the match gets longer. Rules can be left-recursive through each other, too. Put the left-recursive alternatives first, and use a tighter rule for the right operand: in `expr = expr "-" expr | digit` the `expr` on the right takes everything that follows, so `1-2-3` groups to the right.

A rule that isn't left-recursive runs exactly as with `suspend`, so a whole grammar can use `Parser.rule`. `Parser.leftRecursion(grammar)` lists the left-recursive rules, with the path each takes back to itself, for a test to check. In [compiled parsers](#compiled-parsers), a left-recursive rule and what it contains run as closures, not as generated code.

`Expression.make` is still the better tool for a table of operators: it gives each one a precedence and an associativity without a rule per level, and reads each operand once, where a rule reads the right of its last match again to find that it can't grow. Use `Parser.rule` for the rest: postfix chains with arguments of their own, rules that are left-recursive through others, and grammars kept close to a specification.

Low-level parsers can be written directly against the cursor with `Parser.make`, in the same way that any function can be a parser in winnow:

```ts
const upper = Parser.make<string>((state) => {
  const c = state.input.charCodeAt(state.pos)
  if (c >= 65 && c <= 90) {
    state.pos++
    return String.fromCharCode(c)
  }
  return state.atEnd() ? state.eoi("Token", ["uppercase letter"], 1) : state.backtrack("Token", ["uppercase letter"])
})
```

A combinator that runs other parsers should be written with `Parser.combinator` instead, which hands it their steps. A `make` parser is opaque to the [compilers](#compiled-parsers), so in a compiled grammar it runs interpreted, and so does every parser it calls; a `combinator` receives their compiled steps there, so the parsers inside compile with the grammar:

```ts
const twice = <A>(p: Parser.Parser<A>) =>
  Parser.combinator([p], ([step]) => (state) => {
    const a = step(state)
    if (a === Input.Fail) return Input.Fail
    const b = step(state)
    return b === Input.Fail ? Input.Fail : ([a, b] as const)
  })

Parser.parseSync(twice(Token.oneOf("ab")), "ba") // ["b", "a"]
```

A driver that makes many small runs over one buffer, such as a tokenizer reading one token at a time, can run a parser's `step` on an `Input.State` itself and reuse that state between runs. `state.reset(offset, { partial, context })` resets every per-run field, so afterwards the state behaves exactly like `new Input.State(state.input, { offset, partial, context })`, even after a run that failed or returned `Incomplete`:

```ts
const state = new Input.State(buffer)
const token = (offset: number) => {
  const value = lexeme.step(state.reset(offset, { partial: true }))
  if (value !== Input.Fail) return { value, end: state.pos }
  if (state.mode === "Incomplete") return undefined // wait for more input
  throw ParseError.fromFailure(state.input, state.reportedFailure(), state.mode, state.encoding)
}
```

`step` always runs the interpreter; only the runners use [compiled code](#compiled-parsers).

### Combinator overview

| Category | Combinators |
| --- | --- |
| Constructors | `succeed`, `sync`, `empty`, `fail`, `failAt`, `failMessage`, `reject`, `todo`, `suspend`, `rule`, `make`, `location`, `eof` |
| Mapping | `map`, `as`, `asVoid`, `asSome`, `tap`, `tryMap`, `tryMapUnknown`, `mapOrFail`, `filterMap`, `filter`, `filterOrFail`, `mapParser`, `fromEntries` |
| Sequencing | `seq`, `seqWith`, `struct`, `zip`, `zipWith`, `zipLeft`, `zipRight`, `preceded`, `terminated`, `delimited`, `separatedPair`, `flatMap`, `gen`, `Do`/`bind`/`bindTo`/`let` |
| Choice | `alt`, `orElse`, `orElseSucceed`, `dispatch`, `permutation` |
| Repetition | `repeat`, `repeatTill`, `separated`, `separatedFoldl1`, `separatedFoldr1`, `fold` |
| Control | `opt`, `optional`, `cond`, `peek`, `not`, `allConsuming`, `withFastPath` |
| Consumed input | `taken`, `withTaken`, `span`, `withSpan`, `mapSpan` |
| Errors | `cut`, `backtrack`, `complete`, `context`, `expected`, `quiet`, `mapError`, `orFail` |
| Services | `service`, `provideService`, `provide` |
| Recovery | `resumeAfter`, `retryAfter` |
| Debugging | `trace`, `named`, `leftRecursion` |

Repetition ranges follow winnow: `Parser.repeat(p)` matches zero or more times, `Parser.repeat(p, 3)` exactly three times, and `Parser.repeat(p, { min: 1, max: 4 })` between one and four times. When `min` is a positive literal, the result is typed as a non-empty array.

## Tokens, comments and layout

`Lexer` has what most grammars write for themselves: a space consumer that skips whitespace and comments, and tokens that skip the space after them. It follows megaparsec's `Text.Megaparsec.Char.Lexer`.

```ts
const sc = Lexer.space({
  whitespace: Ascii.multispace1,
  lineComment: Lexer.lineComment("//"),
  blockComment: Lexer.blockComment("/*", "*/", { nested: true })
})
const symbol = Lexer.symbol(sc)
const integer = Lexer.lexeme(sc)(Lexer.signed(sc, Ascii.decUint))
const list = Parser.delimited(symbol("["), Parser.separated(integer, symbol(",")), symbol("]"))

Parser.parse(Parser.preceded(sc, list), "[1, - 2 /* two */] // done") // Result.succeed([1, -2])
```

The space consumer is quiet, so errors never list the whitespace and comments that could have come next. A block comment that is never closed is an unrecoverable error at the end of the input.

For grammars where indentation matters, `Lexer.indentBlock(sc, header, item)` parses a header and the items indented below it, returning both. Use two space consumers: one that skips newlines, for the layout, and one that doesn't, for the tokens of a line. Blocks nest through `Parser.suspend`:

```ts
interface Item {
  readonly text: string
  readonly items: ReadonlyArray<Item>
}
const newlines = Lexer.space({ whitespace: Ascii.multispace1, lineComment: Lexer.lineComment("#") })
const spaces = Lexer.space({ whitespace: Ascii.space1, lineComment: Lexer.lineComment("#") })
const item: Parser.Parser<Item, Lexer.IncorrectIndent> = Lexer.indentBlock(
  newlines,
  Lexer.lexeme(spaces)(Ascii.alpha1),
  Parser.suspend(() => item)
).pipe(Parser.map(([text, items]) => ({ text, items })))

Parser.parse(item, "fruit # some\n  apple\n    red\n  pear\n") // fruit: apple (red), pear
Parser.parse(item, "fruit\n    apple\n  pear\n") // Result.fail: incorrect indentation: column 3 should be equal to 5
```

The error's `cause` is a `Lexer.IncorrectIndent`, with the column found and what it should have been. `Lexer.lineFold` parses a construct that continues on more-indented lines, `Lexer.nonIndented` one that must start in column 1, and `Lexer.column` and `Lexer.indentGuard` are there for other rules. A tab counts as one column, as in error positions; pass `{ tabWidth: 8 }` to move it to the next tab stop instead.

## Running parsers

| Runner | Result |
| --- | --- |
| `Parser.parse(p, input)` | `Result<A, ParseError<E>>`; the whole input must be consumed |
| `Parser.parseSync(p, input)` | `A`; throws `ParseError<E>` |
| `Parser.parsePeek(p, input)` | `Result<[remaining, A], ParseError<E>>`, nom-style; the parser stopped at `input.length - remaining.length` |
| `Parser.parsePartial(p, input)` | `Result<Done \| Incomplete, ParseError<E>>` for streaming input; `Done` has the `offset` it stopped at |
| `Parser.parseEffect(p, input)` | `Effect<A, ParseError<E>, R>`; services come from the Effect context |
| `Parser.parseRecoverable(p, input)` | `{ value: Option<A>, errors }` with error recovery enabled |
| `ParserStream.parseMany(p)` | `Stream<I> => Stream<A>` (see [Streaming](#streaming-and-partial-input)) |
| `ParserSchema.make(p)` | a `Schema` decoding strings with the parser |
| `ParserSchema.fromSchema(s)` | a `Schema` decoding strings with the parser derived from `s`, and encoding with the derived printer (see [Parsers from schemas](#parsers-from-schemas)) |
| `Syntax.parse(p, input)` | a `Syntax.Tree`: a syntax tree, the value and the errors (see [Syntax trees](#syntax-trees-and-incremental-parsing)) |

Every `Parser` runner takes an `offset` option, to start parsing part-way into the input. The result is that of parsing `input.slice(offset)`, without the copy, and offsets (`Done`'s `offset`, spans, `ParseError` offsets, lines and columns) are positions in the whole input. A lexer can read one token at a time from a buffer, compiled parsers included:

```ts
const lexeme = Compiler.jit(Parser.preceded(Ascii.multispace0, Ascii.alpha1))

const buffer = "let x = 1"
Parser.parsePartial(lexeme, buffer, { offset: 3 })
// Result.succeed({ _tag: "Done", value: "x", offset: 5 })
Parser.parsePeek(lexeme, buffer, { offset: 0 })
// Result.succeed([" x = 1", "let"]): it stopped at 9 - 6 = 3
```

Parsers over bytes (`Uint8Array`) also accept an `ArrayBuffer`, a `SharedArrayBuffer`, a `DataView` or any other typed array, in the runners and as `ParserStream` chunks. The data is viewed as a `Uint8Array` of the same memory, not copied, so offsets are byte offsets and slices are `Uint8Array`s:

```ts
const response = await fetch(url)
Parser.parse(Text.utf8.rest, await response.arrayBuffer())
Parser.parse(Binary.beU32, new DataView(buffer, 4))
```

Wider typed arrays are viewed in the platform's byte order, which is little endian on all common platforms. So a `Uint16Array` of UTF-16 code units can be parsed with `Text.utf16le`. `Input.fromSource` performs the same conversion.

### Tracing

`Parser.trace(p, name)` reports when `p` is entered and exited, with the offset and outcome, to the tracer given as a runner's `trace` option. `trace: true` writes an indented trace to `console.log`. To send it through Effect's `Logger` instead, record the run with `Parser.collectingTracer()` and log it afterwards; nothing is written while the parser runs:

```ts
import { Effect, References } from "effect"

const pair = Parser.separatedPair(
  Parser.trace(Ascii.alpha1, "key"),
  Token.literal("="),
  Parser.trace(Ascii.digit1, "value")
)
const { tracer, events, log } = Parser.collectingTracer()
Parser.parse(pair, "x=1", { trace: tracer })
events.length // 4: an Enter and an Exit for each traced parser

yield * log.pipe(Effect.provideService(References.MinimumLogLevel, "Debug"))
// > key @0 | "x=1"∅
// < key | +1
// > value @2 | "1"∅
// < value | +1
```

`log` logs at the `Debug` level, which the default minimum level drops. A run with a tracer is interpreted, so a compiled parser reports its traced parts too.

## Compiled parsers

Combinators are flexible but run as a tree of closures. The `Compiler` module turns a grammar into fused, specialized code, without changing how it is written or what it returns:

```ts
import { Compiler } from "@thomasfosterau/effect-parse"

export const json = Compiler.jit(Parser.preceded(ws, value))

Parser.parse(json, text) // same Result as before, about 5 times faster
```

On the JSON example, compiled parsing runs at 5–6 times the speed of the interpreter, for strings, UTF-8 and UTF-16 alike, and at 1–6 times the time of `JSON.parse` depending on the document (see [the benchmarks](ARCHITECTURE.md#performance)). That is 3–5 times as fast as the same JSON grammar in Chevrotain, the fastest of the other JavaScript parser libraries measured, and about 8 and 20 times as fast as in Peggy and Parsimmon ([the comparison](ARCHITECTURE.md#against-other-javascript-parser-libraries)).

There are three compilers, one function each:

- `Compiler.wasm` scans the input in WebAssembly and builds the value with generated JavaScript. It is the fastest on strings and bytes: on the JSON benchmark it takes 17–36% less time than the JIT. It uses the JIT for array input, for streaming, and where `WebAssembly` or `new Function` is unavailable.
- `Compiler.jit` generates JavaScript where `new Function` is allowed, and falls back to the closure compiler where it isn't.
- `Compiler.closure` never generates code. It is meant for pages with a Content Security Policy.

A bundle contains only the compilers it calls. A program that compiles nothing bundles none, and one that uses only `Compiler.closure` contains no `new Function`. esbuild keeps every member of a namespace imported from the root entry, so with esbuild import from the subpaths instead (`import * as Compiler from "@thomasfosterau/effect-parse/Compiler"`). Rolldown and Rollup drop unused members either way.

Each returns the same parser. The code is built on the first run, for each kind of input, and cached. `parse`, `parseSync`, `parsePeek`, `parsePartial`, `parseEffect`, `ParserStream.parseMany` and `ParserStream.parseAll` use it, from any `offset`; `parseRecoverable` and tracing stay interpreted. A driver that keeps its own `Input.State` (a lexer reading one token at a time, say) runs the compiled code with `Parser.run(p, state)`; calling `p.step(state)` directly always runs interpreted.

Compiled code records no diagnostics. When it fails, the parser runs again interpreted, so errors are exactly the same, byte for byte. Callbacks should therefore be pure: on failing input they may run twice, and those whose results are unused may be skipped. A `Compiler.wasm` parse whose trace outgrows WebAssembly memory part-way through starts again on the JIT, so the callbacks that had already run run again, even on input that succeeds. Parsers built with `Parser.make` or `Parser.gen` run interpreted inside compiled code; the parsers given to a `Parser.combinator` compile. See [ARCHITECTURE.md](ARCHITECTURE.md#compiled-parsers) for how compilation works.

Some ways of writing a grammar compile to faster code than others:

- Build objects with `Parser.fromEntries` (or `Parser.map(Object.fromEntries)`) directly on a `separated` or `repeat` of pairs: compiled code assigns the properties as it parses, without the pairs and their array. A lambda that calls `Object.fromEntries` can't be recognized.
- Prefer token sets (`"abc"`, `Token.range`, the `Ascii` and `Text` predicates) to arbitrary predicates: they test code points without allocating, and strings, ranges and the `Ascii` predicates compile to comparisons. A `(c: string) => boolean` predicate receives each character as a new string. For a class of your own, declare it over code points with `Token.codePoints`, listing its ranges if you know them:

  ```ts
  const isNameStart = Token.codePoints("name start", (c) => c === 0x5f || (c >= 0x61 && c <= 0x7a) || c >= 0xc0, [
    [0x5f, 0x5f],
    [0x61, 0x7a],
    [0xc0, 0x10ffff]
  ])
  ```

- Avoid `flatMap` on hot paths: the parser it returns runs interpreted.
- Give `Parser.dispatch` a record of cases, not a function. With a record, compiled code switches on the key and runs the chosen case compiled, and on `Token.any` or `Parser.peek(Token.any)` it switches on the next unit without building the key. The parser a function returns runs interpreted, and if the function builds it (`(c) => Parser.cut(p)`), it is built again on every run.
- Build parsers once, outside callbacks and `Parser.gen` bodies. A parser built while parsing costs an allocation per combinator, every time, and is never compiled.
- On token arrays (the output of a lexer), match tokens with `Token.oneOf`, `Token.noneOf`, `Token.takeWhile` and `Token.anyToken`, with a predicate or a list of tokens: the JIT calls the predicate inline. A `Parser.make` that reads `state.input[state.pos]` runs interpreted, and records a failure, with its expected list, every time it doesn't match.
- Drive a lexer with `Parser.run` on one `Input.State` that you `reset` before each token: no run allocates a state, a `Result` or a slice, and the token parser runs compiled. When a failure only means "try something else", pass `{ diagnostics: false }`, so a failed compiled run isn't repeated interpreted to build an error you won't read. `Compiler.runner(p)` prepares the parser once and returns a function of the state that does what `Parser.run` does, without looking the compiled code up on every run: about 20% faster per token.
- `Ascii.float` and `Text.float` convert numbers as they match them.
- Where a scanner written by hand beats compiled code on the tokens that dominate an input, put it in front of the grammar with `Parser.withFastPath(grammar, fast)`: compiled code runs `fast` first, and it returns `Parser.Defer` for anything it doesn't handle. The grammar stays the specification: interpreted runs, and so every error, use it alone, and `Parser.verifyFastPath(grammar, fast, inputs)` lists where the two disagree, for a test to assert that there are none.
- Build a string from parts with `Parser.fold(part, { init: () => "", f: (acc, x) => acc + x })` rather than `Parser.map(Parser.repeat(part), (parts) => parts.join(""))`: no array per string. A CSV grammar's all-quoted fields parse 40% faster that way.
- Write the end of a run as `Token.takeTill` of one to three characters (`Token.takeTill('"')`, `Token.takeTill(",\r\n")`), not as a predicate: on string input, compiled code finds the end with `indexOf`, up to 9 times as fast on long runs.

[`json-fast.ts`](../examples/json-fast.ts) is the JSON example written this way; it runs records-heavy documents about 1.5 times as fast as [`json-text.ts`](../examples/json-text.ts).

## Describing and checking grammars

Combinators record what they are made of, and the `Grammar` module reads that back without running the parser. `Grammar.toEbnf` writes a grammar as EBNF, for documentation or for a review of what changed:

```ts
import { Ascii, Grammar, Parser, Token } from "@thomasfosterau/effect-parse"

type List = ReadonlyArray<number | List>
const list: Parser.Parser<List, string> = Parser.rule("list", () =>
  Parser.delimited(Token.literal("["), Parser.separated(item, Token.literal(",")), Token.literal("]"))
)
const item = Parser.alt(list, Ascii.decUint).pipe(Parser.named("item"))

Grammar.toEbnf(list)
// list    ::= "[" (item ("," item)*)? "]"
// item    ::= list | decUint
// decUint ::= [0-9]+
```

The rules are the parsers named with `Parser.named`, `Parser.rule` or `Syntax.node`, and those that a `Parser.suspend` stands for. `{ dialect: "iso" }` writes ISO/IEC 14977 instead of the W3C's notation. What a function hides can't be described: the body of `make` or `gen`, what `flatMap` continues with, and what a `filter` accepts are comments that say so, such as `/* only isFinite */`.

`Grammar.describe` returns the same grammar as data, for tools of your own, and `Grammar.toRailroad` lays it out as railroad diagrams, in plain JSON for a renderer to draw. These are the diagrams of [`json.ts`](../examples/json.ts), drawn by [railroad-diagrams](https://github.com/tabatkins/railroad-diagrams) with the few lines in [`railroad.ts`](../examples/railroad.ts):

![Railroad diagrams of the rules of the JSON example: json, ws, value, float, string, array, object and member](json-grammar.svg)

`Grammar.lint` finds likely mistakes, so a test can check that there are none:

```ts
const operator = Parser.alt(Token.literal("="), Token.literal("==")).pipe(Parser.named("operator"))

Grammar.lint(operator)
// [{ _tag: "ShadowedAlternative", rule: "operator", index: 1, by: 0 }]
```

| Lint | Finds |
| --- | --- |
| `ShadowedAlternative` | an alternative that never matches, as an earlier one matches wherever it would |
| `NullableRepeat` | a repetition of something that can match without consuming input, which fails when that happens |
| `LeftRecursion` | a parser that reaches itself through `suspend` before consuming input; `Parser.rule` allows it |
| `UnnamedRule` | a recursive parser with no name, `expected` or `context`, which errors can't name |

It reports only what is certain from the grammar's shape, so it can miss mistakes that depend on what a function does.

## Errors

Failures have a mode, as in winnow:

- **Backtrack**: recoverable. `alt`, `opt`, `repeat` and friends try something else.
- **Cut**: unrecoverable. Use `Parser.cut(p)` once a branch is certain (e.g. after an opening `[`), so errors point at the real problem instead of backtracking to an unhelpful alternative.
- **Incomplete**: partial input ran out (see below).

`ParseError` is a `Schema.TaggedError` with the tag `"ParseError"`. It records the `offset`, `kind`, `expected` set, `context` labels and an optional typed `cause`, and its `message` points at the problem:

```text
Parse error at line 1, column 4:
1 | [1,,2]
  |    ^
while parsing array
expected value, found ","
```

An error is safe to log. It keeps the input (`error.input`, which `position` and `message` read, and which stays alive as long as the error does), but not as one of its own properties, and `toJSON` leaves it out: `JSON.stringify(error)`, Effect's `Cause` rendering and structured loggers write the offset, position, kind, expectations and message, not what was being parsed. The message shows at most 60 characters on each side of the failure (`…` marks the rest), so a failure in a 5 MB line of minified JSON is still a four-line message.

effect-parse tries hard to produce good messages without annotations:

- `alt` merges the expectations of failed branches: `expected "true", "false" or "null"`.
- Optional and repeated parsers leave _hints_, so after `repeat(digit)` a failure reads `expected digit or ")"`.
- The furthest failure wins (the PEG heuristic), so a value that fails after a separator is reported where it failed.
- `Parser.expected("value")` names a rule; `Parser.context("array")` adds "while parsing array".
- `Parser.quiet(skip)` keeps a whitespace or comment skipper out of later errors: without it, every error after the skipper also expects whitespace.

User errors are typed. `Parser.fail(e)`, `Parser.tryMap(f)` and `Parser.filterOrFail(pred, f)` add their error type to `E`, and the error arrives as `ParseError.cause`:

```ts
class OutOfRange extends Schema.TaggedError<OutOfRange, { readonly brand: unique symbol }>()("OutOfRange", {
  value: Schema.Finite
}) {}

const port = Ascii.decUint.pipe(
  Parser.filterOrFail(
    (n) => n < 65536,
    (value) => new OutOfRange({ value })
  )
)
// Parser<number, string | OutOfRange>
```

These checks fail where the checked parser started. A check that can only run once a whole construct has parsed, but should point at the part at fault, returns `Parser.failAt(offset, error)` from a `flatMap`, with an offset from `Parser.location` or `Parser.withSpan`: a mismatched end tag is reported at the end tag, not at the start of the element.

### Reports

`message` describes one error with one caret. `ParseError.renderReports` draws any number of errors from one input, reading the input once, and can also point at where each `Parser.context` label began and add notes:

```ts
const pair = Parser.separatedPair(Ascii.alpha1, Token.literal(": "), Ascii.digit1).pipe(Parser.context("pair"))
const block = Parser.delimited(Token.literal("{\n  "), pair, Token.literal("\n}")).pipe(Parser.context("block"))
const source = "{\n  width: wide\n}"
const invalid = Result.getFailure(Parser.parse(block, source))

ParseError.renderReports(source, [
  ParseError.report(invalid.value, { secondary: "context", notes: ["sizes are in pixels"] })
])
```

```text
Parse error at line 2, column 10:
1 | {
  | - while parsing block
2 |   width: wide
  |          ^ expected digit, found "w"
  |   - while parsing pair
  = note: sizes are in pixels
```

The output is plain text. For colour, pass `style: (role, text) => string`, which is given each heading, label, margin and note with its role (`"error"`, `"label"`, `"gutter"` or `"note"`). `tabWidth` (4) sets how tabs are drawn, and `window` (60) how many characters of a line are shown around each label. `ParseError.contextFrames(error)` gives the labels and offsets themselves; like the input, they are not part of an encoded error.

For an editor, `ParseError.toLspDiagnostic(error, { encoding, source, uri })` gives the error as a Language Server Protocol diagnostic, with its position in the negotiated encoding (`"utf-16"` unless you say otherwise), whether the input was a string or encoded bytes. With the document's `uri`, context labels become `relatedInformation`. `Syntax.lspDiagnostics(tree, options)` converts every error of a [syntax tree](#syntax-trees-and-incremental-parsing).

### Errors across boundaries

A `ParseError` is a schema, so it can be encoded to cross a worker or RPC boundary and decoded on the other side. The encoded form has the fields, the `position` and the rendered `message`, and the `cause` as a defect; the input stays behind, so a decoded error's `input` is `undefined`:

```ts
import { Result, Schema } from "effect"
import { Ascii, ParseError, Parser } from "@thomasfosterau/effect-parse"

const failure = Result.getFailure(Parser.parse(Ascii.decInt, "x"))
// Option.some(ParseError)
const wire = Schema.encodeSync(ParseError.ParseError)(failure.value)
// { _tag: "ParseError", offset: 0, kind: "Digit", ..., position: { line: 1, column: 1 }, message: "Parse error at line 1, column 1: ..." }
Schema.decodeUnknownSync(ParseError.ParseError)(wire).message === failure.value.message // true
```

`ParserStream.BufferLimitError` and `ParserStream.ReadError` are schemas too, and so is `ParserSchema.ParserSchemaError`.

Invalid arguments to a combinator (a negative count, `min > max`, a literal the encoding can't represent) are programmer errors: the combinator throws a `RangeError` or `TypeError` when it is built, never while parsing.

## Streaming and partial input

nom has separate `streaming` and `complete` modules. winnow marks the input as `Partial`. In effect-parse, partiality is decided by the runner, so every parser works in both modes:

```ts
Parser.parsePartial(Ascii.digit1, "123")
// Result.succeed({ _tag: "Incomplete", needed: Option.some(1) })   -- more digits may follow
Parser.parsePartial(Ascii.digit1, "123;")
// Result.succeed({ _tag: "Done", value: "123", offset: 3 })
```

`ParserStream.parseMany` connects this to Effect streams. It buffers chunks, retries on `Incomplete`, and parses the tail in complete mode when the stream ends:

```ts
import { Effect, Stream } from "effect"
import { Ascii, Parser, ParserStream, Token } from "@thomasfosterau/effect-parse"

const line = Parser.terminated(Ascii.decInt, Token.literal("\n"))

Stream.make("1\n2", "3\n", "4\n").pipe(ParserStream.parseMany(line), Stream.runCollect)
// Effect<[1, 23, 4], ParseError<string>>
```

### Parsing a download as it arrives

`ParserStream.parseAll` parses a stream as one document, and does not wait for it to end: each chunk is parsed as it arrives. When the input runs out mid-way, repetitions (`repeat`, `separated`, `fold`, `escaped`, ...) remember how far they got, so the next attempt carries on from there rather than starting over. `parseResponse` and `parseReadable` do the same for web streams, so the body of a `fetch` response is parsed straight from its bytes, without decoding it first or waiting for the download:

```ts
import { Effect } from "effect"
import { Compiler, ParserStream, Text } from "@thomasfosterau/effect-parse"

const json = Compiler.jit(jsonGrammar(Text.utf8)) // see examples/json-text.ts

const value = await Effect.runPromise(ParserStream.parseResponse(await fetch(url), json))
```

The result, and any error, is the same as parsing the whole body at once. Compiled parsers stream compiled. With the JSON example on a 2 MB document, `parseResponse` returns about 1 ms after the last byte at 10 MB/s, and keeps pace with `Response.json()` at 25 MB/s; on faster connections the native parser is quicker (`vp run bench:stream`).

### Untrusted streams

Every stream runner bounds what it buffers. `maxBufferSize` (in tokens: UTF-16 code units, bytes or array elements) defaults to 64 MiB (`ParserStream.defaultMaxBufferSize`) on `parseMany`, `parseAll`, `parseReadable` and `parseResponse`; a stream that exceeds it fails with a `ParserStream.BufferLimitError` (`limit`, `size`), a different tagged error from `ParseError`, so "too large" and "malformed" can be answered differently:

```ts
import { Effect } from "effect"
import { ParserStream } from "@thomasfosterau/effect-parse"

const body = ParserStream.parseResponse(await fetch(url), json, { maxBufferSize: 8 * 1024 * 1024 }).pipe(
  Effect.catchTag("BufferLimitError", (e) => Effect.fail(`payload too large: ${e.size} > ${e.limit} bytes`))
)
```

`parseMany` counts the input it has not consumed yet (one unfinished value, so a missing delimiter is caught); the other three hold the whole input and count all of it, and `parseResponse` fails before reading the body when `Content-Length` is already over the limit. Pass `Infinity` to turn the limit off for input you trust.

To set the limit once for a whole program, rather than on every call, provide `ParserStream.MaxBufferSize`; a `maxBufferSize` option still wins for its call:

```ts
import { Effect, Stream } from "effect"
import { ParserStream } from "@thomasfosterau/effect-parse"

const lines = Stream.make("a\n", "b\n").pipe(ParserStream.parseMany(line), Stream.runCollect)
lines.pipe(Effect.provideService(ParserStream.MaxBufferSize, 1024 * 1024))
```

The runners trace themselves: `parseMany`, `parseAll` and `parseResponse` run in spans of those names (`ParserStream.parseAll`, …), with the limit and, for `parseAll`, the input size as attributes. Nothing is traced per chunk or per parser step.

## Services

Parsers can require Effect services. These replace winnow's `Stateful` input: configuration, symbol tables, indentation stacks and so on.

```ts
import { Context, Effect } from "effect"

class Radix extends Context.Service<Radix, number>()("Radix") {}

const number = Parser.service(Radix).pipe(
  Parser.flatMap((radix) => Ascii.alphanumeric1.pipe(Parser.map((s) => parseInt(s, radix))))
)
// Parser<number, never, Radix>

Parser.parse(Parser.provideService(number, Radix, 16), "ff") // 255
Parser.parseEffect(number, "777").pipe(Effect.provideService(Radix, 8)) // Effect<511>
```

## Parsers from schemas

`ParserSchema.toParser` derives a parser from an Effect `Schema`, and `ParserSchema.toPrinter` the printer that writes the same text, so a text format can be declared once, as the schema of the values it holds. Annotations, set with `ParserSchema.annotate` (under the key `ParserSchema.annotationKey`), say how each part is written: a `prefix` and `suffix`, the `separator` between fields, elements or entries, the `keySeparator` of `key=value` entries, whether `whitespace` may surround that text, or a `parser` and `print` that replace the derived ones.

```ts
import { Schema } from "effect"

const Point = Schema.Struct({ x: Schema.Int, y: Schema.Int }).pipe(
  ParserSchema.annotate({ prefix: "(", separator: ",", suffix: ")", whitespace: true })
)

const Config = Schema.Struct({
  name: Schema.String,
  origin: Point,
  color: Schema.optionalKey(
    Schema.Int.pipe(ParserSchema.annotate({ parser: Ascii.hexUint, print: (n) => n.toString(16), prefix: "#" }))
  )
}).pipe(ParserSchema.annotate({ separator: ";", keySeparator: "=" }))

const config = ParserSchema.toParser(Config)
Parser.parse(config, "origin=( 1, -2 );name=main;color=#ff")
// Result.succeed({ name: "main", origin: { x: 1, y: -2 }, color: 255 })

Parser.parse(config, "name=main;origin=(1,x)")
// Result.fail(ParseError):
//   Parse error at line 1, column 21:
//   1 | name=main;origin=(1,x)
//     |                     ^
//   expected one of "+-" or digit, found "x"

const print = ParserSchema.toPrinter(Config)
print({ name: "main", origin: { x: 1, y: -2 }, color: 255 })
// Result.succeed("name=main;origin=(1,-2);color=#ff")
```

Without annotations, a struct or tuple is its fields in order, an array its elements, a union its first member that parses, and a `suspend`ed schema recursion. A string runs to the next separator or suffix; a number is decimal, and an integer when the schema checks `isInt`. A record, or a struct with a `keySeparator`, is `key=value` entries in any order. A schema's checks and transformations (a `Class`, `NumberFromString`, a brand) run as `Schema.decode` runs them, and their failures are parse errors whose `cause` is the `SchemaError`. The doc comment of `toParser` lists every rule. A part with no derivation and no annotation (`Schema.Unknown`, a record without a `keySeparator`) makes `toParser`, `toPrinter` and `fromSchema` throw a `ParserSchema.ParserSchemaError`; for schemas that don't come from your own code, `toParserResult` and `fromSchemaResult` return it in a `Result` instead.

A printer writes the text its parser reads, without optional whitespace, and fails with a `SchemaError` on a value it cannot write so that it reads back: a string holding the separator that would end it, or a part with a `parser` but no `print`.

A derived parser is an ordinary parser: it composes with the combinators, and the [compilers](#compiled-parsers) compile it. `ParserSchema.fromSchema(schema)` wraps the parser and the printer as a `Schema` from `string`. Encoding parses the printed text back, and fails if that gives a different value, so decoding what it encoded always gives the value back, even where the grammar is ambiguous.

### Schema tooling

A `ParserSchema` from `make` or `fromSchema` is a `Schema` from `string`, so Effect's schema tooling applies to it, with what a parser implies:

```ts
const Version = ParserSchema.make(
  Parser.struct({ major: Ascii.decUint, minor: Parser.preceded(Token.literal("."), Ascii.decUint) }),
  { encode: ({ major, minor }) => `${major}.${minor}` }
)

const standard = Schema.toStandardSchemaV1(Version)
standard["~standard"].validate("1.2") // { value: { major: 1, minor: 2 } }
standard["~standard"].validate("1;2")
// { issues: [{ path: [], message: "Parse error at line 1, column 2: …" }] }

Schema.toJsonSchemaDocument(Version).schema // { type: "string" }

const PointText = ParserSchema.fromSchema(Point)
Schema.toJsonSchemaDocument(Schema.toType(PointText)).schema
// { type: "object", properties: { x: { type: "integer", … }, y: … }, required: ["x", "y"], … }
```

- `Schema.toStandardSchemaV1` validates by parsing. A value that is not a string fails with `Expected string`, and a parse error is one issue at the root path whose message is the rendered `ParseError`.
- `Schema.toJsonSchemaDocument` describes the encoded side, which is a plain `string`: JSON Schema can't express the grammar, so it has no `pattern`. Annotations on the `ParserSchema`, or a checked string piped into it, don't change that, so if a JSON Schema consumer needs the format, describe it there by hand. The decoded side, `Schema.toType(schema)`, is the source schema for `fromSchema` and exports as that; for `make` it is the schema given as `type`, or an opaque declaration without one, which exports as `{}`.
- `Arbitrary.schema`, still unstable in Effect, generates decoded values from a `fromSchema` schema, which `Schema.encode` prints; a `make` schema has no arbitrary to derive unless it is given a `type`, so it throws.

`make` takes the decoded type as a schema with `type`, and its guard and checks then run on the type side, as they do for a `fromSchema` schema: `Schema.is` answers by them, the parser's output is validated against them on decode, and encoding validates the value against them before `encode` sees it.

```ts
const Typed = ParserSchema.make(
  Parser.struct({ major: Ascii.decUint, minor: Parser.preceded(Token.literal("."), Ascii.decUint) }),
  {
    encode: ({ major, minor }) => `${major}.${minor}`,
    type: Schema.Struct({ major: Schema.Int, minor: Schema.Int })
  }
)
Schema.is(Typed)({ major: 1, minor: 2 }) // true
Schema.is(Typed)(42) // false
```

Without `type` the decoded side is an unchecked declaration: `Schema.is` accepts every value, and encoding hands whatever it is given to `encode`.

## Binary codecs

A `BinaryCodec` describes a binary format once, to read and to write it. There is a codec for every number in `Binary`, under the same name, and combinators for the rest:

```ts
import { BinaryCodec as C, Parser } from "@thomasfosterau/effect-parse"

const Header = C.struct({
  magic: C.literal(new Uint8Array([0xca, 0xfe])),
  flags: C.bits({ version: 4, compressed: "bool", priority: 3 }),
  name: C.lengthPrefixed(C.beU16, C.utf8),
  offsets: C.array(C.u8, C.leU32) // a u8 count, then the items
})

const header = {
  magic: new Uint8Array([0xca, 0xfe]),
  flags: { version: 1, compressed: true, priority: 2 },
  name: "hi",
  offsets: [7]
}

C.encode(Header, header)
// Result.succeed(Uint8Array [0xca, 0xfe, 0x1a, 0, 2, 0x68, 0x69, 1, 7, 0, 0, 0])
Parser.parse(C.decoder(Header), bytes) // Result.succeed(header)

C.encode(Header, { ...header, offsets: [7, -1] })
// Result.fail(EncodeError): offsets[1]: expected an integer from 0 to 4294967295, got -1
```

- **Reading.** `C.decoder` returns an ordinary parser, built from `Binary` and `Bits`: it streams, compiles and combines like any other. Bytes in its values are views of the input.
- **Writing.** `C.encode` returns a new `Uint8Array`. `C.encodeInto(codec, value, target, { offset })` writes into a buffer of yours and returns the number of bytes written, and `C.size(codec, value)` says how many that will be. A value that doesn't fit its field is an `EncodeError` with the `path` to it, never truncated. The one exception is an `f32`, which rounds to the nearest 32-bit float.
- **The rest of the data.** `C.utf8` and `C.rest` read to the end of the input, or of the `C.lengthPrefixed` data around them, so they come last; anything after them throws when the codec is built. `C.lengthPrefixed` data must fill its length exactly.
- **Schemas.** `C.toSchema(codec)` is a `Schema` from `Uint8Array`.

`C.transform` maps a codec to another type with a pair of functions. That is also how to write a length that is a `bigint`, or that counts more or less than the data:

```ts
// A 64-bit length that includes its own eight bytes
const messageLength = C.beU64.pipe(C.transform({ decode: (n) => Number(n) - 8, encode: (n: number) => BigInt(n + 8) }))
C.encode(C.lengthPrefixed(messageLength, C.utf8), "hi")
// Result.succeed(Uint8Array [0, 0, 0, 0, 0, 0, 0, 10, 0x68, 0x69])
```

## Unicode text and encodings

`Token` reads strings by code point, but the `Ascii` character classes and numbers only cover ASCII, and they treat bytes as ASCII. The `Text` module adds Unicode parsers that work with any encoding. `Text.make(encoding)` builds a set of parsers (`Text.TextParsers<I>`), and sets are provided for the common encodings:

| Parsers                        | Input        | Offsets           |
| ------------------------------ | ------------ | ----------------- |
| `Text.string`                  | `string`     | UTF-16 code units |
| `Text.utf8`                    | `Uint8Array` | bytes             |
| `Text.utf16le`, `Text.utf16be` | `Uint8Array` | bytes             |
| `Text.latin1`                  | `Uint8Array` | bytes             |

Every set has the same members (`any`, `literal`, `caseless`, `oneOf`, `takeWhile`, `takeUntil`, `alpha1`, `digit1`, `space1`, `identifier`, `lineEnding`, `decInt`, `float`, `escaped`, `bom`, ...), and every parser returns `string`s. A grammar written once against `TextParsers<I>` therefore parses any of these inputs:

```ts
import { Encoding, Parser, Text } from "@thomasfosterau/effect-parse"

const assignment = <I extends string | Uint8Array>(T: Text.TextParsers<I>) =>
  Parser.separatedPair(T.identifier, Parser.delimited(T.space0, T.literal("≔"), T.space0), T.decInt)

Parser.parse(assignment(Text.string), "größe ≔ 42") // ["größe", 42]
Parser.parse(assignment(Text.utf8), new TextEncoder().encode("größe ≔ 42")) // ["größe", 42]
Parser.parse(assignment(Text.utf16le), Encoding.utf16le.encode("größe ≔ 42"))
```

- **Unicode classes.** `alpha1` matches `"Ωμέγα"`, `digit1` matches `"١٢٣"`, `space1` matches a no-break space, and `identifier` follows UAX #31. The predicates (`Text.isLetter`, `Text.isWhitespace`, `Text.isIdStart`, ...) also work with `Token`, and `Text.property("Script=Greek")` tests any Unicode property. Numbers (`decInt`, `float`) take ASCII digits only, as most languages do.
- **Bytes are decoded as they are parsed.** Offsets stay byte offsets, and `Parser.taken` still returns a zero-copy `Uint8Array`. On partial input, a character split across chunks reports `Incomplete`, so `ParserStream.parseMany` parses a byte stream as text without decoding it first.
- **Decoding is strict.** Invalid UTF-8 and unpaired surrogates never match. Errors on encoded bytes show the input as text:

  ```text
  Parse error at line 1, column 3 (byte 2):
  1 | ab�c
    |   ^
  expected letter or end of input, found invalid UTF-8 0xff
  ```

- **Byte order marks.** `Encoding.sniff(bytes)` picks an encoding from a BOM, and `T.bom` skips one.
- **Binary data.** The byte parsers accept `ArrayBuffer`s, `DataView`s and typed arrays too (see [Running parsers](#running-parsers)).
- **Custom encodings.** `Text.make` accepts any `Encoding.Encoding`: a `decode` function plus a few properties.

JavaScript strings are parsed natively, and the `Text` parsers only decode byte input. Converting strings to bytes up front would be slower: a `TextDecoder` call to produce each slice costs several times more than `String.prototype.slice`. `vp run bench` compares the paths with a JSON grammar written once for every encoding ([`json-text.ts`](../examples/json-text.ts)). In our runs `Text.string` was roughly 5–15% slower than the `Token`/`Ascii` parsers, and parsing UTF-8 directly was within about 10% of decoding it first.

## Syntax trees and incremental parsing

The `Syntax` module builds concrete syntax trees, like [Tree-sitter](https://tree-sitter.github.io): trees of nodes with spans, parents and siblings, which can be searched by position, walked with a cursor, and parsed again _incrementally_ after an edit.

Mark the rules that should appear in the tree with `Syntax.node`. Outside `Syntax.parse` the marks change nothing (compiled parsers compile them away), so a grammar can be used both for values and for trees:

```ts
import { Ascii, Parser, Syntax, Token } from "@thomasfosterau/effect-parse"
import * as Option from "effect/Option"

const name = Syntax.node(Ascii.alpha1, "name")
const number = Syntax.node(Ascii.decInt, "number")
const pair = Syntax.node(
  Parser.separatedPair(Syntax.field(name, "key"), Syntax.token(Token.literal("=")), Syntax.field(number, "value")),
  "pair"
)
const config = Parser.separated(pair, Token.literal("\n"))

const tree = Syntax.parse(config, "width=80\nheight=24")
String(tree.root)
// (document (pair key: (name) value: (number)) (pair key: (name) value: (number)))

const node = tree.descendantAt(16) // the deepest node at offset 16
node.kind // "number"
node.text // "24"
node.value // 24, the parser's output
node.parent.pipe(
  Option.flatMap((pair) => pair.childByField("key")),
  Option.map((key) => key.text)
) // Option.some("height")
tree.lineColumn(node.start) // { line: 2, column: 8 }
tree.value // Option.some([["width", 80], ["height", 24]])
```

Each node's `value` is its parser's output, so a tree carries the parsed values as well as the structure. `Syntax.token` marks _anonymous_ nodes (punctuation, keywords), which are left out of `namedChildren` and of the printed tree, and `Syntax.field` names a child in its parent. Nodes have `children`, `namedChildren`, `parent`, `nextSibling`, `previousSibling`, `childAt(offset)`, `descendantAt(start, end?)` and `descendants()`; `tree.walk()` returns a `TreeCursor` with Tree-sitter's `gotoFirstChild`, `gotoNextSibling`, `gotoParent`, `gotoFirstChildForOffset`, and so on.

**Errors.** A syntax parse always returns a tree. Failures recovered with `Parser.resumeAfter` or `Parser.retryAfter` (recovery is always on here) become `ERROR` nodes over the input that was skipped, and so does any input left after a fatal failure. `tree.errors` lists them as `ParseError`s, and `Syntax.lspDiagnostics(tree)` as diagnostics for a language server.

**Incremental parsing.** After an edit, `Syntax.reparse(tree, newInput, edits?)` parses the new input reusing the nodes of the old tree that the edit leaves unchanged; `Syntax.replace(tree, start, end, text)` does the edit too. The result is exactly the tree a fresh parse gives (the test suite checks this on random edits), but only the nodes around the edit are parsed again:

```ts
const edited = Syntax.replace(tree, 6, 8, "100") // "width=100\nheight=24"
edited.value // Option.some([["width", 100], ["height", 24]])
edited.reused // 2: "width", and the second pair as a whole
```

The edits are Tree-sitter's `{ start, oldEnd, newEnd }`, applied in order; without them the edit is found by comparing the two inputs. A node is reused when it was built by the same `Syntax.node` and the input its parse _looked at_ is unchanged. That includes lookahead: a node is parsed again when an edit lands just after it, if its parse read that far (to see that a number ended, say). Built-in parsers record how far they read; custom ones may need the `lookahead` option. Values are reused as they are, so a node's value should depend only on its input: not on services, closure state or absolute offsets (`Parser.span`, `Parser.location`); use the node's `start` and `end` instead.

**Queries.** `Syntax.query` compiles patterns written in a subset of Tree-sitter's [query language](https://tree-sitter.github.io/tree-sitter/using-parsers/queries/index.html), and `Syntax.matches` runs them on a tree. A malformed query is a `QueryError` with its position. When the query is a literal, the types know its capture names:

```ts
const query = Result.getOrThrow(
  Syntax.query(`
    (pair key: (name) @key value: (number) @value)
    ((name) @builtin (#any-of? @builtin "width" "height"))
  `)
)
for (const match of Syntax.matches(query, tree)) {
  match.pattern // 0 for the first pattern, 1 for the second
  match.captures.map((c) => [c.name, c.node.text]) // [["key", "width"], ["value", "80"]], then [["builtin", "width"]], …
}
Syntax.captures(query, tree) // the captures of every match, in document order
```

Patterns can use kinds, fields, anonymous nodes (`"="`), the wildcards `(_)` and `_`, `(ERROR)`, alternatives (`[…]`), the quantifiers `?`, `*` and `+` on child patterns, and the predicates `#eq?`, `#not-eq?`, `#match?`, `#not-match?` and `#any-of?`. Children are matched in order, with any others between them. A quantified pattern takes as many children as it can before the one the next unquantified pattern matches. Anchors, negated fields, sibling sequences and directives are errors. To search only around an edit, pass the range of the new text, `{ range: [start, end] }`: the matches whose outermost node overlaps it are found without visiting the rest of the tree.

On a 0.58 M-character JSON document (`vp run bench:syntax`), building the tree takes about twice as long as parsing the value interpreted, and reparsing after a one-character edit takes about 2 ms, against 80 ms for the full parse. Most of that is stepping over the 2000 reused elements of the top-level array; the tree is not rebalanced as Tree-sitter's is.

## Markdown

`Markdown` parses [CommonMark](https://spec.commonmark.org/0.31.2/) 0.31.2 to a typed tree. The extensions of [GitHub Flavored Markdown](https://github.github.com/gfm/), and footnotes, are off unless you ask for them, one by one or all together as `Markdown.gfm`:

```ts
const root = Result.getOrThrow(Markdown.parse("- [x] ~~old~~ *new*", { extensions: Markdown.gfm }))

Markdown.parse("~~old~~", { extensions: { strikethrough: true } })
```

The options are `tables`, `strikethrough`, `taskListItems`, `autolinkLiterals`, `footnotes` and `math`.

`math` isn't in `Markdown.gfm`, as it changes what a `$` means. It reads `$…$` and `$$…$$` in text as `inlineMath` nodes, and `$$…$$` on lines of its own as a `math` block, each with its TeX as the `value`. Prices stay text: white space can't follow the first `$` or precede the second, and a digit can't follow the second.

```ts
Markdown.parse("It costs $5, or $x^2$.", { extensions: { ...Markdown.gfm, math: true } })
```

**The tree** has the node types and fields of [mdast](https://github.com/syntax-tree/mdast), so a `switch` on `type` narrows a node. It differs in three ways. Each node has a `span`, its offsets in the input. A value that may be absent (a link's `title`, a code block's `lang`) is an `Option`. And reference links are resolved to `link` nodes, with the definitions kept as `definition` nodes. Every node type has a `Schema` of its name, which encodes to plain JSON, so a tree can be stored or sent:

```ts
const json = Schema.encodeSync(Markdown.Root)(root)
Schema.decodeSync(Markdown.Root)(json) // the same tree
```

**Failures.** Every string is Markdown, so nothing in a document's content fails. Parsing fails only when the document is beyond a limit you can set: `maxDepth`, how deep nodes nest (200 unless given), and `maxLength`, how long the input is (no limit unless given). The error's `cause` is then a `Markdown.LimitError` with the `limit` and its `maximum`. Within the limits parsing takes time in proportion to the input, whatever is in it.

```ts
Markdown.parse(text, { maxLength: 100_000 }) // Result.fail(ParseError), with a LimitError, for a longer text
```

**Untrusted documents.** The parser keeps raw HTML as `html` nodes and URLs as they are written, `javascript:` ones included. Whatever renders the tree must sanitise both. With `html: false` there are no `html` nodes: tags and comments are read as text.

`Markdown.parser(options)` is the same as a `Parser`, for `ParserStream.parseAll` and the other runners. It takes the rest of the input, and in a stream waits for the end, since a definition there can change what comes before it.

`vp run bench:markdown` compares it with markdown-it and micromark. On this guide it takes about 1.2 ms, 1.4 ms with every extension, against 1.7 ms for markdown-it, which gives inline tokens no positions, and 20 ms for `mdast-util-from-markdown`, micromark's own tree. On the examples of the CommonMark spec, which are short and full of markup, it is as fast as markdown-it.

## Modules

| Module | Contents | winnow / nom equivalent |
| --- | --- | --- |
| `Parser` | the type, combinators, runners | `Parser` trait, `combinator` / `combinator`, `branch`, `multi`, `sequence` |
| `Token` | `any`, `literal`, `oneOf`, `noneOf`, `take`, `takeWhile`, `takeTill`, `takeUntil`, `takeUntilAny`, `rest`, `range`, `codePoints` | `token` / `bytes` |
| `Text` | Unicode parsers for any encoding: `string`, `utf8`, `utf16le`, `utf16be`, `latin1`, `make`; Unicode predicates | — |
| `Encoding` | text encodings for `Text`, `sniff` | — |
| `Ascii` | character classes, `lineEnding`, `decInt`, `decUint`, `hexUint`, `float`, `caseless`, `takeEscaped`, `escaped`, `Ascii.bytes.*` | `ascii` / `character`, `number` |
| `Binary` | `u8`, `beU16` … `leI128`, floats, `lengthTake`, `lengthRepeat`, `lengthAndThen` | `binary` / `number`, `multi::length_*` |
| `BinaryCodec` | [codecs](#binary-codecs) that read and write: the numbers of `Binary`, `bytes`, `literal`, `utf8`, `struct`, `tuple`, `array`, `lengthPrefixed`, `bits`; `encode`, `encodeInto`, `decoder`, `toSchema` | — |
| `Bits` | `bits`, `bytes`, `take`, `takeBig`, `pattern`, `bool` | `binary::bits` / `bits` |
| `Expression` | Pratt parser with prefix, postfix and infix operators | `combinator::expression` / `nom-language::precedence` |
| `Lexer` | [whitespace, comments, lexemes and layout](#tokens-comments-and-layout): `space`, `lineComment`, `blockComment`, `lexeme`, `symbol`, `signed`, `column`, `indentGuard`, `nonIndented`, `indentBlock`, `lineFold` | — (megaparsec) |
| `Compiler` | `jit`, `closure`: [compiled parsers](#compiled-parsers) | — |
| `Grammar` | `describe`, `toEbnf`, `toRailroad`, `lint`: [grammars as data, EBNF and diagrams](#describing-and-checking-grammars) | — |
| `ParseError` | the error type, reports, LSP diagnostics, `lineColumn`, `formatExpected` | `error` |
| `ParserStream` | `parseMany`, `parseAll` over Effect `Stream`s | `Partial` / `streaming` |
| `ParserSchema` | `make`: a `Schema` from a parser; `toParser`, `toPrinter`, `fromSchema`, `annotate`: a parser and printer from an annotated `Schema` | — |
| `Syntax` | syntax trees: `node`, `token`, `field`, `parse`, incremental `reparse` and `replace`, `query`, `matches` and `captures`, `Tree`, `SyntaxNode`, `TreeCursor` | — (Tree-sitter) |
| `Markdown` | [CommonMark and GFM](#markdown) to a tree like mdast's: `parse`, `parser`, `gfm`, a schema for each node | — |
| `Nom` | nom names and argument orders (`tag`, `many0`, `separatedList1`, `mapRes`, …) | nom |
| `Input` | input types and the `State` cursor for `Parser.make` | `stream` |

Token parsers that cannot infer their input type take a type argument that defaults to `string`, like a Rust turbofish:

```ts
Token.take(4) // Parser<string>
Token.take<Uint8Array>(4) // Parser<Uint8Array, never, never, Uint8Array>
Token.oneOf<ReadonlyArray<Tok>>((t) => t.kind === "Number")
```

## Coming from nom or winnow

| nom                     | winnow                              | effect-parse                                        |
| ----------------------- | ----------------------------------- | --------------------------------------------------- |
| `tag("x")`              | `"x"`, `literal("x")`               | `Token.literal("x")`                                |
| `char('x')`             | `'x'`                               | `Token.literal("x")`                                |
| `alt((a, b))`           | `alt((a, b))`                       | `Parser.alt(a, b)`                                  |
| `(a, b)` / `tuple`      | `(a, b)`                            | `Parser.seq(a, b)`                                  |
| —                       | `seq!(S { a: .., b: .. })`          | `Parser.struct({ a, b })`                           |
| `many0(p)`              | `repeat(0.., p)`                    | `Parser.repeat(p)`                                  |
| `many1(p)`              | `repeat(1.., p)`                    | `Parser.repeat(p, { min: 1 })`                      |
| `count(p, n)`           | `repeat(n, p)`                      | `Parser.repeat(p, n)`                               |
| `separated_list0(s, p)` | `separated(0.., p, s)`              | `Parser.separated(p, s)`                            |
| `fold_many0(p, i, f)`   | `repeat(0.., p).fold(i, f)`         | `Parser.fold(p, { init, f })`                       |
| `many_till(p, e)`       | `repeat_till(0.., p, e)`            | `Parser.repeatTill(p, e)`                           |
| `take_while1(f)`        | `take_while(1.., f)`                | `Token.takeWhile(f, { min: 1 })`                    |
| `map(p, f)`             | `p.map(f)`                          | `Parser.map(p, f)` / `p.pipe(Parser.map(f))`        |
| `map_res(p, f)`         | `p.try_map(f)`                      | `Parser.tryMap(p, f)` (`f` returns a `Result`)      |
| `map_opt(p, f)`         | `p.verify_map(f)`                   | `Parser.filterMap(p, f)` (`f` returns an `Option`)  |
| `verify(p, f)`          | `p.verify(f)`                       | `Parser.filter(p, f)`                               |
| `value(v, p)`           | `p.value(v)`                        | `Parser.as(p, v)`                                   |
| `recognize(p)`          | `p.take()`                          | `Parser.taken(p)`                                   |
| `consumed(p)`           | `p.with_taken()`                    | `Parser.withTaken(p)`                               |
| `map_parser(p, q)`      | `p.and_then(q)`                     | `Parser.mapParser(p, q)`                            |
| `flat_map(p, f)`        | `p.flat_map(f)`                     | `Parser.flatMap(p, f)`                              |
| `cut(p)`                | `cut_err(p)`                        | `Parser.cut(p)`                                     |
| `context("x", p)`       | `p.context(StrContext::Label("x"))` | `Parser.context(p, "x")`                            |
| `complete(p)`           | `p.complete_err()`                  | `Parser.complete(p)`                                |
| `IResult`               | `parse_peek`                        | `Parser.parsePeek`                                  |
| `streaming::*`          | `Partial<I>`                        | `Parser.parsePartial`, `ParserStream`               |
| —                       | `dispatch!`                         | `Parser.dispatch(selector, cases)`                  |
| —                       | `Stateful<I, S>`                    | `Parser.service` + Effect `Context`                 |
| —                       | `LocatingSlice`                     | `Parser.span`, `Parser.withSpan`, `Parser.location` |
| —                       | `resume_after`                      | `Parser.resumeAfter` + `Parser.parseRecoverable`    |

The `Nom` module provides the nom names directly, with nom's argument orders, for mechanical ports.

## Examples

[`examples/`](../examples) contains ports of winnow's examples, each with tests in [`test/examples.test.ts`](../test/examples.test.ts):

- [`json.ts`](../examples/json.ts): JSON with `dispatch`, `cut` and escapes
- [`json-text.ts`](../examples/json-text.ts): the same grammar written once against `Text.TextParsers`, for strings, UTF-8 and UTF-16
- [`json-fast.ts`](../examples/json-fast.ts): the same grammar written for compiled parsers, with `Parser.fromEntries`
- [`json-tape.ts`](../examples/json-tape.ts): the same grammar building no values at all: it appends 16-byte records to memory from [effect-ext](https://github.com/thomasfosterau/effect-ext)'s `Allocator`, and strings are read as views of the input's bytes. On UTF-8 input it parses about 1.4 times as fast as `TextDecoder` and `JSON.parse`, and leaves no garbage
- [`arithmetic.ts`](../examples/arithmetic.ts): direct evaluation, an AST via the Pratt parser, and a lexer plus a parser over the token array
- [`ini.ts`](../examples/ini.ts): INI files with a generator-style parser
- [`http.ts`](../examples/http.ts): HTTP requests over bytes, complete and streamed
- [`png.ts`](../examples/png.ts): the chunks of a PNG file, read and written with one `BinaryCodec`
- [`sexpr.ts`](../examples/sexpr.ts): s-expressions with typed evaluation errors
- [`jq.ts`](../examples/jq.ts): a subset of [jq](https://jqlang.org): its filter language with the Pratt parser and its JSON input with the compiled `json-fast.ts` grammar, behind an `effect/cli` command in [`jq-cli.ts`](../examples/jq-cli.ts); `vp run bench:jq` races it against the real `jq`
- [`railroad.ts`](../examples/railroad.ts): draws any grammar as railroad diagrams, from `Grammar.toRailroad`
- [`json-syntax.ts`](../examples/json-syntax.ts): JSON as a syntax tree for editors, with fields, `ERROR` nodes for malformed elements, and incremental reparsing (tested in [`test/Syntax.test.ts`](../test/Syntax.test.ts))

`vp run bench` (from a clone) compares the JSON examples, on each encoding, with `JSON.parse`.

[`examples/ripgrep`](../examples/ripgrep) is a larger example, a package of its own: `erg`, a search tool with ripgrep's command line whose regex engine is built from these combinators (Rust's regex syntax parsed with effect-parse, and compiled to a backtracking matcher over UTF-8 bytes, behind ripgrep-style literal prefilters and a lazy DFA), with a harness that benchmarks it against ripgrep, grep and other search tools, and tests that compare its output with ripgrep's.

/**
 * A subset of [jq](https://jqlang.org), the JSON processor, written with
 * effect-parse: the filter language is parsed with the Pratt `Expression`
 * parser, and the JSON input with the grammar of `json-fast.ts`, compiled.
 * `jq-cli.ts` puts it behind an `effect/cli` command, and
 * `bench/jq.bench.ts` races it against the real `jq`.
 *
 * Supported: `.`, `..`, `.foo`, `."foo"`, `.[e]`, `.[a:b]`, `.[]`, `?`,
 * `|`, `,`, `//`, `and`, `or`, comparisons, `+ - * / %`, unary `-`,
 * literals, `[…]`, `{…}` (with `{a}`, `{"a": …}` and `{(e): …}` keys),
 * `if … then … elif … else … end`, `try … catch …` and the common builtins
 * (`length`, `keys`, `map`, `select`, `sort_by`, `group_by`, `to_entries`,
 * …; see `builtins` below). Not supported: variables, `reduce`, `def`,
 * assignment, paths, regular expressions and string interpolation.
 *
 * Objects are plain JavaScript objects, so integer-like keys come out
 * first, where jq keeps input order.
 *
 * ```ts
 * const program = Jq.compile(".[] | select(.active) | .name")
 * Jq.run(program, '[{"name": "a", "active": true}]', { compact: true }).output // '"a"\n'
 * ```
 */
import * as Array from "effect/Array"
import * as Option from "effect/Option"
import * as Order from "effect/Order"
import * as Predicate from "effect/Predicate"
import { Compiler, Expression, Lexer, Parser, Text } from "@thomasfosterau/effect-parse"
import { jsonGrammar } from "./json-fast.ts"
import type { Json } from "./json.ts"

import { at as arrayAt, recordAt } from "../src/internal/array.ts"
// -----------------------------------------------------------------------------
// Syntax tree
// -----------------------------------------------------------------------------

/** A jq filter. */
export type Filter =
  | { readonly _tag: "Identity" }
  | { readonly _tag: "Recurse" }
  | { readonly _tag: "Literal"; readonly value: Json }
  | { readonly _tag: "Field"; readonly target: Filter; readonly name: string }
  | { readonly _tag: "Index"; readonly target: Filter; readonly index: Filter }
  | {
      readonly _tag: "Slice"
      readonly target: Filter
      readonly from: Filter | undefined
      readonly to: Filter | undefined
    }
  | { readonly _tag: "Iterate"; readonly target: Filter }
  | { readonly _tag: "Try"; readonly body: Filter; readonly handler: Filter | undefined }
  | { readonly _tag: "Pipe"; readonly left: Filter; readonly right: Filter }
  | { readonly _tag: "Comma"; readonly left: Filter; readonly right: Filter }
  | { readonly _tag: "Alternative"; readonly left: Filter; readonly right: Filter }
  | { readonly _tag: "And"; readonly left: Filter; readonly right: Filter }
  | { readonly _tag: "Or"; readonly left: Filter; readonly right: Filter }
  | { readonly _tag: "Binary"; readonly op: BinaryOp; readonly left: Filter; readonly right: Filter }
  | { readonly _tag: "Negate"; readonly body: Filter }
  | { readonly _tag: "Array"; readonly body: Filter | undefined }
  | { readonly _tag: "Object"; readonly entries: ReadonlyArray<readonly [Filter, Filter]> }
  | { readonly _tag: "If"; readonly cond: Filter; readonly ok: Filter; readonly otherwise: Filter }
  | { readonly _tag: "Call"; readonly name: string; readonly args: ReadonlyArray<Filter> }

/** The arithmetic and comparison operators. */
export type BinaryOp = "+" | "-" | "*" | "/" | "%" | "==" | "!=" | "<" | "<=" | ">" | ">="

const identity: Filter = { _tag: "Identity" }

// -----------------------------------------------------------------------------
// Filter parser
// -----------------------------------------------------------------------------

const textString = Text.string

const ws = textString.takeWhile(" \t\r\n").pipe(Parser.named("ws"))
const lexeme = Lexer.lexeme(ws)
const sym = Lexer.symbol(ws)

const isIdentStart = (character: string) =>
  (character >= "a" && character <= "z") || (character >= "A" && character <= "Z") || character === "_"
const isIdentChar = (character: string) => isIdentStart(character) || (character >= "0" && character <= "9")
const identRaw = textString
  .taken(Parser.preceded(textString.takeWhile(isIdentStart, 1), textString.takeWhile(isIdentChar)))
  .pipe(Parser.named("word"))
const keywords = new Set(["if", "then", "elif", "else", "end", "and", "or", "try", "catch"])
/** A field name after `.`: keywords are allowed there. */
const fieldName = Parser.alt(
  lexeme(identRaw),
  Parser.suspend(() => stringLit)
)
const ident = lexeme(identRaw.pipe(Parser.filter((name) => !keywords.has(name)))).pipe(Parser.expected("identifier"))
/** A keyword: the word, not the start of a longer identifier. */
const keyword = (word: string) =>
  lexeme(identRaw.pipe(Parser.filter((name) => name === word))).pipe(Parser.expected(`\`${word}\``))

const escapeChar = Parser.dispatch(textString.any, {
  '"': Parser.succeed('"'),
  "\\": Parser.succeed("\\"),
  "/": Parser.succeed("/"),
  b: Parser.succeed("\b"),
  f: Parser.succeed("\f"),
  n: Parser.succeed("\n"),
  r: Parser.succeed("\r"),
  t: Parser.succeed("\t"),
  u: textString.takeWhile("0123456789abcdefABCDEF", 4).pipe(Parser.map((h) => String.fromCharCode(parseInt(h, 16))))
}).pipe(Parser.expected("escape sequence"))

const stringLit = lexeme(
  Parser.preceded(
    textString.literal('"'),
    Parser.cut(
      Parser.terminated(textString.escaped(textString.takeTill('"\\'), "\\", escapeChar), textString.literal('"'))
    )
  )
).pipe(Parser.context("string"), Parser.named("string"))

const numberLit = lexeme(textString.float)

const pipe: Parser.Parser<Filter> = Parser.suspend(() => filter)

/** `[e]`, `[]` or `[a:b]` after a term. */
const bracketSuffix: Parser.Parser<(target: Filter) => Filter> = Parser.preceded(
  sym("["),
  Parser.cut(
    Parser.alt(
      sym("]").pipe(Parser.as((target: Filter): Filter => ({ _tag: "Iterate", target }))),
      Parser.terminated(
        Parser.alt(
          Parser.preceded(
            sym(":"),
            pipe.pipe(
              Parser.map((to) => (target: Filter): Filter => ({ _tag: "Slice", target, from: undefined, to }))
            )
          ),
          Parser.zipWith(
            pipe,
            Parser.opt(Parser.preceded(sym(":"), Parser.optional(pipe))),
            (index, slice) =>
              (target: Filter): Filter =>
                Option.isNone(slice)
                  ? { _tag: "Index", target, index }
                  : { _tag: "Slice", target, from: index, to: slice.value }
          )
        ),
        sym("]")
      )
    )
  )
).pipe(Parser.named("bracket suffix"))

/** `.foo`, `."foo"` or `.[…]` after a term. */
const dotSuffix: Parser.Parser<(target: Filter) => Filter> = Parser.preceded(
  textString.literal("."),
  Parser.alt(
    fieldName.pipe(
      Parser.map((name) => (target: Filter): Filter => ({ _tag: "Field", target, name }))
    ),
    bracketSuffix
  )
)

const optionalSuffix = sym("?").pipe(Parser.as((body: Filter): Filter => ({ _tag: "Try", body, handler: undefined })))

const args = Parser.delimited(sym("("), Parser.separated(pipe, sym(";"), { min: 1 }), Parser.cut(sym(")")))

const objectKey: Parser.Parser<readonly [Filter, Filter | undefined]> = Parser.alt(
  Parser.alt(ident, stringLit).pipe(
    Parser.map((name): readonly [Filter, Filter | undefined] => [
      { _tag: "Literal", value: name },
      { _tag: "Field", target: identity, name }
    ])
  ),
  Parser.delimited(sym("("), pipe, sym(")")).pipe(Parser.map((key) => [key, undefined] as const))
)

const objectValue: Parser.Parser<Filter> = Parser.suspend(() => entryValue)

const objectEntry = Parser.zipWith(
  objectKey,
  Parser.optional(Parser.preceded(sym(":"), Parser.cut(objectValue))),
  ([key, shorthand], value): readonly [Filter, Filter] => {
    if (value !== undefined) return [key, value]
    if (shorthand !== undefined) return [key, shorthand]
    return [key, key]
  }
)

/** After `if` or `elif`: the condition, the branch, and what follows it. */
const ifBody: Parser.Parser<Filter> = Parser.zipWith(
  Parser.zipWith(Parser.terminated(pipe, keyword("then")), pipe, (cond, then) => [cond, then] as const),
  Parser.alt(
    Parser.preceded(keyword("elif"), Parser.cut(Parser.suspend(() => ifBody))),
    Parser.delimited(keyword("else"), pipe, keyword("end")),
    keyword("end").pipe(Parser.as(identity))
  ),
  ([cond, ok], otherwise): Filter => ({ _tag: "If", cond, ok, otherwise })
).pipe(Parser.named("if body"))

const ifThen: Parser.Parser<Filter> = Parser.preceded(keyword("if"), Parser.cut(ifBody))

const tryCatch: Parser.Parser<Filter> = Parser.preceded(
  keyword("try"),
  Parser.cut(
    Parser.zipWith(
      Parser.suspend(() => postfixTerm),
      Parser.optional(
        Parser.preceded(
          keyword("catch"),
          Parser.suspend(() => postfixTerm)
        )
      ),
      (body, handler): Filter => ({ _tag: "Try", body, handler: handler ?? { _tag: "Call", name: "empty", args: [] } })
    )
  )
)

const term: Parser.Parser<Filter> = Parser.alt(
  sym("..").pipe(Parser.as<Filter>({ _tag: "Recurse" })),
  Parser.preceded(
    textString.literal("."),
    Parser.alt(
      fieldName.pipe(Parser.map((name): Filter => ({ _tag: "Field", target: identity, name }))),
      bracketSuffix.pipe(Parser.map((suffix) => suffix(identity))),
      ws.pipe(Parser.as(identity))
    )
  ),
  numberLit.pipe(Parser.map((value): Filter => ({ _tag: "Literal", value }))),
  stringLit.pipe(Parser.map((value): Filter => ({ _tag: "Literal", value }))),
  Parser.delimited(sym("("), pipe, Parser.cut(sym(")"))),
  Parser.delimited(sym("["), Parser.optional(pipe), Parser.cut(sym("]"))).pipe(
    Parser.map((body): Filter => ({ _tag: "Array", body }))
  ),
  Parser.delimited(sym("{"), Parser.separated(objectEntry, sym(",")), Parser.cut(sym("}"))).pipe(
    Parser.map((entries): Filter => ({ _tag: "Object", entries }))
  ),
  ifThen,
  tryCatch,
  Parser.zipWith(ident, Parser.optional(args), (name, left): Filter => {
    if (left === undefined) {
      if (name === "null") return { _tag: "Literal", value: null }
      if (name === "true") return { _tag: "Literal", value: true }
      if (name === "false") return { _tag: "Literal", value: false }
    }
    return { _tag: "Call", name, args: left ?? [] }
  })
).pipe(Parser.expected("filter"), Parser.named("term"))

/** A term and its suffixes: `.a.b[0][]?`. */
const postfixTerm: Parser.Parser<Filter> = Parser.zipWith(
  term,
  Parser.repeat(Parser.alt(dotSuffix, bracketSuffix, optionalSuffix)),
  (target, suffixes) => suffixes.reduce((acc, suffix) => suffix(acc), target)
).pipe(Parser.named("postfix term"))

const binary =
  (op: BinaryOp) =>
  (left: Filter, _: unknown, right: Filter): Filter => ({ _tag: "Binary", op, left, right })
const node =
  (tag: "Pipe" | "Comma" | "Alternative" | "And" | "Or") =>
  (left: Filter, _: unknown, right: Filter): Filter => ({ _tag: tag, left, right })

const operators = [
  Expression.prefix(sym("-"), 90, (_, body: Filter): Filter => ({ _tag: "Negate", body })),
  Expression.infixLeft(sym("*"), 80, binary("*")),
  Expression.infixLeft(
    lexeme(Parser.terminated(textString.literal("/"), Parser.not(textString.literal("/")))),
    80,
    binary("/")
  ),
  Expression.infixLeft(sym("%"), 80, binary("%")),
  Expression.infixLeft(sym("+"), 70, binary("+")),
  Expression.infixLeft(sym("-"), 70, binary("-")),
  Expression.infixLeft(sym("=="), 60, binary("==")),
  Expression.infixLeft(sym("!="), 60, binary("!=")),
  Expression.infixLeft(sym("<="), 60, binary("<=")),
  Expression.infixLeft(sym(">="), 60, binary(">=")),
  Expression.infixLeft(sym("<"), 60, binary("<")),
  Expression.infixLeft(sym(">"), 60, binary(">")),
  Expression.infixLeft(keyword("and"), 50, node("And")),
  Expression.infixLeft(keyword("or"), 40, node("Or")),
  Expression.infixRight(sym("//"), 30, node("Alternative"))
] as const

/**
 * The value of an object entry: anything but `,` at the top level (jq itself
 * accepts only terms and pipes of terms there; this is a superset).
 */
const entryValue: Parser.Parser<Filter> = Expression.make({
  operand: postfixTerm,
  operators: [...operators, Expression.infixRight(sym("|"), 10, node("Pipe"))]
}).pipe(Parser.named("entry value"))

const filter: Parser.Parser<Filter> = Expression.make({
  operand: postfixTerm,
  operators: [
    ...operators,
    Expression.infixLeft(sym(","), 20, node("Comma")),
    Expression.infixRight(sym("|"), 10, node("Pipe"))
  ]
}).pipe(Parser.named("filter"))

/** A whole jq program, surrounded by optional whitespace. */
export const program: Parser.Parser<Filter> = Parser.delimited(ws, filter, Parser.eof).pipe(Parser.named("program"))

/** Parses a jq program, throwing its `ParseError` on a syntax error. */
export const parseFilter = (source: string): Filter => Parser.parseSync(program, source)

// -----------------------------------------------------------------------------
// Evaluation
// -----------------------------------------------------------------------------

/** A jq runtime error, such as indexing a number. */
export class JqError extends Error {
  readonly value: Json
  constructor(value: Json) {
    super(Predicate.isString(value) ? value : JSON.stringify(value))
    this.value = value
  }
}

/** Carries an error raised downstream of a `try` through it unhandled. */
class Downstream {
  readonly error: unknown
  constructor(error: unknown) {
    this.error = error
  }
}

/** A compiled filter: calls `emit` once per output. */
type Fn = (input: Json, emit: (output: Json) => void) => void

const typeOf = (value: Json): string =>
  value === null
    ? "null"
    : typeof value === "boolean"
      ? "boolean"
      : typeof value === "number"
        ? "number"
        : typeof value === "string"
          ? "string"
          : globalThis.Array.isArray(value)
            ? "array"
            : "object"

const typeRank: Record<string, number> = { null: 0, boolean: 1, number: 3, string: 4, array: 5, object: 6 }
const rank = (value: Json) => (value === false ? 1 : value === true ? 2 : recordAt(typeRank, typeOf(value)))

const isArray = (value: Json): value is ReadonlyArray<Json> => globalThis.Array.isArray(value)
const isObject = (value: Json): value is { readonly [key: string]: Json } =>
  value !== null && typeof value === "object" && !globalThis.Array.isArray(value)

const compareScalars = (left: number | string, right: number | string): -1 | 0 | 1 =>
  left < right ? -1 : left > right ? 1 : 0

const compareArrays = (left: ReadonlyArray<Json>, right: ReadonlyArray<Json>): -1 | 0 | 1 => {
  const smallest = Math.min(left.length, right.length)
  for (let position = 0; position < smallest; position++) {
    const ordering = compare(arrayAt(left, position), arrayAt(right, position))
    if (ordering !== 0) return ordering
  }
  return compareScalars(left.length, right.length)
}

const compareObjects = (
  left: { readonly [key: string]: Json },
  right: { readonly [key: string]: Json }
): -1 | 0 | 1 => {
  const ka = Array.sort(Object.keys(left), Order.String)
  const compareArraysValue = compareArrays(ka, Array.sort(Object.keys(right), Order.String))
  if (compareArraysValue !== 0) return compareArraysValue
  for (const key of ka) {
    const ordering = compare(recordAt(left, key), recordAt(right, key))
    if (ordering !== 0) return ordering
  }
  return 0
}

/** jq's total order: null < false < true < numbers < strings < arrays < objects. */
export const compare: Order.Order<Json> = (left, right) => {
  const ra = rank(left)
  const rb = rank(right)
  if (ra !== rb) return ra < rb ? -1 : 1
  // Same rank, so the same type: only the first value's type is tested
  if (typeof left === "number" || typeof left === "string") {
    // SAFETY: `b` has `a`'s rank, so `a`'s type
    const other = right as typeof left
    return compareScalars(left, other)
  }
  if (isArray(left)) {
    // SAFETY: `b` has `a`'s rank, so it is an array too
    const bs = right as ReadonlyArray<Json>
    return compareArrays(left, bs)
  }
  if (isObject(left)) {
    // SAFETY: `b` has `a`'s rank, so it is an object too
    const bo = right as { readonly [key: string]: Json }
    return compareObjects(left, bo)
  }
  return 0
}

const fail = (message: string): never => {
  throw new JqError(message)
}

const describe = (value: Json): string => {
  const text = JSON.stringify(value)
  return `${typeOf(value)} (${text.length > 11 ? `${text.slice(0, 10)}...` : text})`
}

const truthy = (value: Json) => value !== null && value !== false

const deepMerge = (left: { readonly [key: string]: Json }, right: { readonly [key: string]: Json }) => {
  const out: Record<string, Json> = { ...left }
  for (const key of Object.keys(right)) {
    const outEntry = out[key]
    const recordAtResult = recordAt(right, key)
    out[key] =
      outEntry !== undefined && isObject(outEntry) && isObject(recordAtResult)
        ? deepMerge(outEntry, recordAtResult)
        : recordAtResult
  }
  return out
}

const cannot = (left: Json, result: Json, verb: string): never =>
  fail(`${describe(left)} and ${describe(result)} cannot be ${verb}`)

const plus = (left: Json, right: Json): Json => {
  if (left === null) return right
  if (right === null) return left
  if (typeof left === "number" && typeof right === "number") return left + right
  if (typeof left === "string" && typeof right === "string") return left + right
  if (isArray(left) && isArray(right)) return [...left, ...right]
  if (isObject(left) && isObject(right)) return { ...left, ...right }
  return cannot(left, right, "added")
}

const minus = (left: Json, right: Json): Json => {
  if (typeof left === "number" && typeof right === "number") return left - right
  if (isArray(left) && isArray(right)) return left.filter((item) => !right.some((other) => compare(item, other) === 0))
  return cannot(left, right, "subtracted")
}

const times = (left: Json, right: Json): Json => {
  if (typeof left === "number" && typeof right === "number") return left * right
  if (isObject(left) && isObject(right)) return deepMerge(left, right)
  if (typeof left === "string" && typeof right === "number") return left.repeat(Math.max(0, Math.ceil(right)))
  return cannot(left, right, "multiplied")
}

const divide = (left: Json, right: Json): Json => {
  if (typeof left === "string" && typeof right === "string") return left.split(right)
  if (typeof left !== "number" || typeof right !== "number") return cannot(left, right, "divided")
  return right === 0 ? cannot(left, right, "divided because the divisor is zero") : left / right
}

const modulo = (left: Json, right: Json): Json => {
  if (typeof left !== "number" || typeof right !== "number") return cannot(left, right, "divided")
  const truncated = Math.trunc(right)
  return truncated === 0 ? cannot(left, right, "divided because the divisor is zero") : Math.trunc(left) % truncated
}

/** The binary operators: jq's arithmetic, and comparisons in its order. */
const binaryOps: { readonly [Op in BinaryOp]: (l: Json, r: Json) => Json } = {
  "==": (left, right) => compare(left, right) === 0,
  "!=": (left, right) => compare(left, right) !== 0,
  "<": (left, right) => compare(left, right) < 0,
  "<=": (left, right) => compare(left, right) <= 0,
  ">": (left, right) => compare(left, right) > 0,
  ">=": (left, right) => compare(left, right) >= 0,
  "+": plus,
  "-": minus,
  "*": times,
  "/": divide,
  "%": modulo
}

const indexArray = (target: ReadonlyArray<Json>, key: number): Json => {
  const whole = Math.floor(key)
  return target[whole < 0 ? target.length + whole : whole] ?? null
}

const index = (target: Json, key: Json): Json => {
  if (target === null) return null
  if (typeof key === "string" && isObject(target)) return Object.hasOwn(target, key) ? recordAt(target, key) : null
  if (typeof key === "number" && isArray(target)) return indexArray(target, key)
  return fail(`Cannot index ${typeOf(target)} with ${typeof key === "string" ? `"${key}"` : typeOf(key)}`)
}

const slice = (target: Json, from: Json, to: Json): Json => {
  if (target === null) return null
  if (!isArray(target) && typeof target !== "string") return fail(`Cannot index ${typeOf(target)} with object`)
  const len = target.length
  const clamp = (value: Json, dflt: number) => {
    if (value === null) return dflt
    if (typeof value !== "number") return fail("Start and end indices of an array slice must be numbers")
    const whole = Math.floor(value)
    return Math.max(0, Math.min(len, whole < 0 ? len + whole : whole))
  }
  return target.slice(clamp(from, 0), clamp(to, len))
}

const iterate = (value: Json, emit: (output: Json) => void) => {
  if (isArray(value)) {
    for (let position = 0; position < value.length; position++) emit(arrayAt(value, position))
  } else if (isObject(value)) {
    for (const key in value) emit(recordAt(value, key))
  } else {
    fail(`Cannot iterate over ${describe(value)}`)
  }
}

const recurse = (value: Json, emit: (output: Json) => void) => {
  emit(value)
  if (isArray(value)) for (const item of value) recurse(item, emit)
  else if (isObject(value)) for (const key in value) recurse(recordAt(value, key), emit)
}

const length = (value: Json): Json => {
  if (value === null) return 0
  if (typeof value === "boolean") return fail(`boolean (${value}) has no length`)
  if (typeof value === "number") return Math.abs(value)
  if (typeof value === "string") {
    let count = 0
    for (const _ of value) count++
    return count
  }
  return isArray(value) ? value.length : Object.keys(value).length
}

const keysOf = (value: Json, sorted: boolean): Json => {
  if (isArray(value)) return value.map((_, position) => position)
  if (isObject(value)) return sorted ? Array.sort(Object.keys(value), Order.String) : Object.keys(value)
  return fail(`${describe(value)} has no keys`)
}

const add = (value: Json): Json => {
  let acc: Json = null
  iterate(value, (item) => {
    acc = plus(acc, item)
  })
  return acc
}

const toEntries = (value: Json): Json => {
  if (!isObject(value)) return fail(`${describe(value)} has no keys`)
  return Object.keys(value).map((key) => ({ key, value: recordAt(value, key) }))
}

/** An entry's key, under any of the names `from_entries` accepts, as a string. */
const entryKey = (entry: { readonly [key: string]: Json }): string => {
  const key = entry.key ?? entry.k ?? entry.name ?? entry.Name ?? entry.K ?? entry.Key ?? null
  if (typeof key === "string") return key
  if (typeof key === "number" || typeof key === "boolean") return String(key)
  return fail(`Cannot use ${describe(key)} as object key`)
}

const fromEntries = (value: Json): Json => {
  const out: Record<string, Json> = {}
  iterate(value, (entry) => {
    if (!isObject(entry)) return fail(`Cannot index ${typeOf(entry)} with "key"`)
    out[entryKey(entry)] = entry.value ?? entry.v ?? entry.Value ?? entry.V ?? null
  })
  return out
}

interface Keyed {
  readonly x: Json
  readonly key: Json
}

const byKey: Order.Order<Keyed> = Order.mapInput(compare, (keyed: Keyed) => keyed.key)

/** The elements of an array with their keys, sorted (stably) by key. */
const sortKeyed = (value: Json, keyOf: (x: Json) => Json): ReadonlyArray<Keyed> => {
  if (!isArray(value)) return fail(`${describe(value)} cannot be sorted, as it is not an array`)
  return Array.sort(
    value.map((item) => ({ x: item, key: keyOf(item) })),
    byKey
  )
}

/** Sorts by a key of each element, stably. */
const sortBy = (value: Json, keyOf: (x: Json) => Json): Array<Json> => sortKeyed(value, keyOf).map((keyed) => keyed.x)

const collect = (transform: Fn, input: Json): Array<Json> => {
  const out: Array<Json> = []
  transform(input, (item) => {
    out.push(item)
  })
  return out
}

/** The outputs of `transform` gathered into an array: jq's `[f]` used as a sort key. */
const keyFn = (transform: Fn) => (item: Json) => collect(transform, item)

const flatten = (value: Json, depth: number): Array<Json> => {
  if (!isArray(value)) return fail(`Cannot flatten ${typeOf(value)}`)
  const out: Array<Json> = []
  for (const item of value) {
    if (isArray(item) && depth > 0) out.push(...flatten(item, depth - 1))
    else out.push(item)
  }
  return out
}

const tostring = (value: Json): string => (typeof value === "string" ? value : JSON.stringify(value))

const numeric =
  (transform: (n: number) => number, message = "number required") =>
  (value: Json): Json =>
    typeof value === "number" ? transform(value) : fail(`${describe(value)} ${message}`)

const textual =
  (transform: (s: string) => Json, message: string) =>
  (value: Json): Json =>
    typeof value === "string" ? transform(value) : fail(`${describe(value)} ${message}`)

const reverse = (value: Json): Json => {
  if (value === null) return []
  if (typeof value === "string") return globalThis.Array.from(value).reverse().join("")
  return isArray(value) ? [...value].reverse() : fail(`Cannot reverse ${typeOf(value)}`)
}

const tonumber = (value: Json): Json => {
  if (typeof value === "number") return value
  const currentNaN = typeof value === "string" && value.trim() !== "" ? Number(value) : NaN
  return Number.isNaN(currentNaN) ? fail(`Cannot parse ${describe(value)} as JSON`) : currentNaN
}

const arrayOf =
  (transform: (a: ReadonlyArray<Json>) => Json, message: string) =>
  (value: Json): Json =>
    isArray(value) ? transform(value) : fail(`${describe(value)} ${message}`)

/** Builtins of no arguments: one output per input. */
const simple: Record<string, (v: Json) => Json> = {
  length,
  utf8bytelength: textual((text) => new TextEncoder().encode(text).length, "only strings have UTF-8 byte length"),
  not: (value) => !truthy(value),
  keys: (value) => keysOf(value, true),
  keys_unsorted: (value) => keysOf(value, false),
  add,
  type: typeOf,
  sort: (value) => sortBy(value, (item) => item),
  unique: (value) =>
    sortBy(value, (item) => item).filter(
      (item, position, jsons) => position === 0 || compare(arrayAt(jsons, position - 1), item) !== 0
    ),
  reverse,
  min: arrayOf((jsons) => sortBy(jsons, (item) => item)[0] ?? null, "has no minimum"),
  max: arrayOf((jsons) => sortBy(jsons, (item) => item).at(-1) ?? null, "has no maximum"),
  first: (value) => index(value, 0),
  last: (value) => index(value, -1),
  floor: numeric(Math.floor),
  ceil: numeric(Math.ceil),
  round: numeric(Math.round),
  sqrt: numeric(Math.sqrt),
  abs: numeric(Math.abs, "has no absolute value"),
  tostring,
  tonumber,
  tojson: (value) => JSON.stringify(value),
  fromjson: textual((text) => parseJson(text)[0] ?? null, "cannot be parsed as JSON"),
  ascii_downcase: textual(
    (text) => text.replace(/[A-Z]/g, (character) => character.toLowerCase()),
    "cannot be lowercased"
  ),
  ascii_upcase: textual(
    (text) => text.replace(/[a-z]/g, (character) => character.toUpperCase()),
    "cannot be uppercased"
  ),
  to_entries: toEntries,
  from_entries: fromEntries,
  flatten: (value) => flatten(value, Infinity),
  any: arrayOf((jsons) => jsons.some(truthy), "cannot be iterated over"),
  all: arrayOf((jsons) => jsons.every(truthy), "cannot be iterated over"),
  isnan: (value) => (typeof value === "number" ? Number.isNaN(value) : fail(`${describe(value)} number required`)),
  infinite: () => Infinity,
  nan: () => NaN,
  null: () => null
}

/** `arrays`, `objects`, …: the input if it is of the type, else nothing. */
const typeFilters: Record<string, (v: Json) => boolean> = {
  arrays: isArray,
  objects: isObject,
  iterables: (value) => isArray(value) || isObject(value),
  scalars: (value) => !isArray(value) && !isObject(value),
  strings: Predicate.isString,
  numbers: Predicate.isNumber,
  booleans: Predicate.isBoolean,
  nulls: (value) => value === null,
  values: (value) => value !== null
}

const missingArgument = (): never => {
  throw new RangeError("Missing builtin argument")
}

/** Calls `emit` with `fn(x)` for each output `x` of the argument. */
const unary =
  (fn: (input: Json, x: Json) => Json) =>
  ([arg = missingArgument()]: ReadonlyArray<Fn>): Fn =>
  (input, emit) =>
    arg(input, (item) => emit(fn(input, item)))

/** A builtin over two strings: the input and each output of its argument. */
const strings = (name: string, fn: (s: string, t: string) => Json) =>
  unary((value, item) =>
    typeof value === "string" && typeof item === "string" ? fn(value, item) : fail(`${name}() requires string inputs`)
  )

/** Collects the outputs of `transform` for each element of the input. */
const mapAll = (transform: Fn, input: Json): Array<Json> => {
  const out: Array<Json> = []
  iterate(input, (item) =>
    transform(item, (other) => {
      out.push(other)
    })
  )
  return out
}

const mapValues =
  ([transform = missingArgument()]: ReadonlyArray<Fn>): Fn =>
  (input, emit) => {
    const first = (item: Json) => collect(transform, item).slice(0, 1)
    if (isArray(input)) return emit(input.flatMap(first))
    if (!isObject(input)) return fail(`Cannot iterate over ${describe(input)}`)
    const out: Record<string, Json> = {}
    for (const key in input) for (const other of first(recordAt(input, key))) out[key] = other
    emit(out)
  }

const groupBy =
  ([transform = missingArgument()]: ReadonlyArray<Fn>): Fn =>
  (input, emit) => {
    const groups: Array<Array<Json>> = []
    const sorted = sortKeyed(input, keyFn(transform))
    sorted.forEach((keyed, position) => {
      if (position > 0 && compare(arrayAt(sorted, position - 1).key, keyed.key) === 0)
        arrayAt(groups, groups.length - 1).push(keyed.x)
      else groups.push([keyed.x])
    })
    emit(groups)
  }

const uniqueBy =
  ([transform = missingArgument()]: ReadonlyArray<Fn>): Fn =>
  (input, emit) => {
    const sorted = sortKeyed(input, keyFn(transform))
    emit(
      sorted
        .filter((keyed, position) => position === 0 || compare(arrayAt(sorted, position - 1).key, keyed.key) !== 0)
        .map((keyed) => keyed.x)
    )
  }

/** `any(f)` and `all(f)`: whether `transform` is truthy for some or every element. */
const quantifier =
  (every: boolean) =>
  ([transform = missingArgument()]: ReadonlyArray<Fn>): Fn =>
  (input, emit) => {
    let result = every
    iterate(input, (item) =>
      transform(item, (other) => {
        if (truthy(other) !== every) result = !every
      })
    )
    emit(result)
  }

const range = (from: Json, to: Json, emit: (output: Json) => void) => {
  if (typeof from !== "number" || typeof to !== "number") return fail("Range bounds must be numeric")
  for (let currentFrom = from; currentFrom < to; currentFrom++) emit(currentFrom)
}

const joinPart = (item: Json): string => {
  if (item === null) return ""
  if (typeof item === "object") return fail(`Cannot join with ${typeOf(item)}`)
  return typeof item === "string" ? item : String(item)
}

const join = (input: Json, sep: Json): Json => {
  if (!isArray(input)) return fail(`Cannot iterate over ${describe(input)}`)
  if (typeof sep !== "string") return fail(`${describe(sep)} cannot be used as a separator`)
  return input.map(joinPart).join(sep)
}

/** The builtins that take arguments, by `name/arity`; each gets its compiled arguments. */
const builtins: Record<string, (args: ReadonlyArray<Fn>) => Fn> = {
  "empty/0": () => () => {},
  "error/0": () => (input) => {
    throw new JqError(input)
  },
  "error/1":
    ([transform = missingArgument()]) =>
    (input) =>
      transform(input, (item) => {
        throw new JqError(item)
      }),
  "recurse/0": () => recurse,
  "recurse/1":
    ([transform = missingArgument()]) =>
    (input, emit) => {
      const go = (value: Json) => {
        emit(value)
        transform(value, go)
      }
      go(input)
    },
  "select/1":
    ([transform = missingArgument()]) =>
    (input, emit) =>
      transform(input, (item) => {
        if (truthy(item)) emit(input)
      }),
  "map/1":
    ([transform = missingArgument()]) =>
    (input, emit) =>
      emit(mapAll(transform, input)),
  "map_values/1": mapValues,
  "with_entries/1":
    ([transform = missingArgument()]) =>
    (input, emit) =>
      emit(fromEntries(mapAll(transform, toEntries(input)))),
  "has/1": unary((input, key) => {
    if (isObject(input) && typeof key === "string") return Object.hasOwn(input, key)
    if (isArray(input) && typeof key === "number") return key >= 0 && key < input.length
    return fail(`Cannot check whether ${typeOf(input)} has a ${typeOf(key)} key`)
  }),
  "sort_by/1":
    ([transform = missingArgument()]) =>
    (input, emit) =>
      emit(sortBy(input, keyFn(transform))),
  "group_by/1": groupBy,
  "unique_by/1": uniqueBy,
  "min_by/1":
    ([transform = missingArgument()]) =>
    (input, emit) =>
      emit(sortBy(input, keyFn(transform))[0] ?? null),
  "max_by/1":
    ([transform = missingArgument()]) =>
    (input, emit) =>
      emit(sortBy(input, keyFn(transform)).at(-1) ?? null),
  "any/1": quantifier(false),
  "all/1": quantifier(true),
  "first/1":
    ([transform = missingArgument()]) =>
    (input, emit) =>
      collect(transform, input).slice(0, 1).forEach(emit),
  "last/1":
    ([transform = missingArgument()]) =>
    (input, emit) =>
      collect(transform, input).slice(-1).forEach(emit),
  "limit/2":
    ([transform = missingArgument(), next = missingArgument()]) =>
    (input, emit) =>
      transform(input, (value) => {
        if (typeof value !== "number") return fail("Invalid limit: must be a number")
        collect(next, input).slice(0, Math.max(0, value)).forEach(emit)
      }),
  "range/1":
    ([transform = missingArgument()]) =>
    (input, emit) =>
      transform(input, (value) => range(0, value, emit)),
  "range/2":
    ([transform = missingArgument(), next = missingArgument()]) =>
    (input, emit) =>
      transform(input, (from) => next(input, (to) => range(from, to, emit))),
  "flatten/1": unary((input, data) =>
    typeof data === "number" && data >= 0 ? flatten(input, data) : fail("flatten depth must not be negative")
  ),
  "join/1": unary(join),
  "split/1": strings("split", (left, right) => (left === "" ? [] : left.split(right))),
  "startswith/1": strings("startswith", (left, right) => left.startsWith(right)),
  "endswith/1": strings("endswith", (left, right) => left.endsWith(right)),
  "ltrimstr/1": unary((input, item) =>
    typeof input === "string" && typeof item === "string" && input.startsWith(item) ? input.slice(item.length) : input
  ),
  "rtrimstr/1": unary((input, item) =>
    typeof input === "string" && typeof item === "string" && item !== "" && input.endsWith(item)
      ? input.slice(0, input.length - item.length)
      : input
  )
}

const builtin = (name: string, args: ReadonlyArray<Fn>): Fn => {
  const key = `${name}/${args.length}`
  const make = builtins[key]
  if (make !== undefined) return make(args)
  const fn = args.length === 0 ? simple[name] : undefined
  if (fn !== undefined) return (input, emit) => emit(fn(input))
  const is = args.length === 0 ? typeFilters[name] : undefined
  if (is === undefined) return fail(`${key} is not defined`)
  return (input, emit) => {
    if (is(input)) emit(input)
  }
}

const optional = (callback: Filter | undefined): Fn =>
  callback === undefined ? (_, emit) => emit(null) : compileFilter(callback)

/** Runs `body`, handing its errors (but not those raised downstream) to `handler`. */
const tryFn =
  (body: Fn, handler: Fn | undefined): Fn =>
  (input, emit) => {
    try {
      body(input, (item) => {
        try {
          emit(item)
        } catch (error) {
          throw new Downstream(error)
        }
      })
    } catch (error) {
      if (error instanceof Downstream) throw error.error
      if (!(error instanceof JqError)) throw error
      if (handler !== undefined) handler(error.value, emit)
    }
  }

/** `left // right`: the truthy outputs of `left`, or if there are none, `right`'s. */
const alternative =
  (left: Fn, right: Fn): Fn =>
  (input, emit) => {
    let any = false
    try {
      left(input, (item) => {
        if (truthy(item)) {
          any = true
          emit(item)
        }
      })
    } catch (error) {
      if (!(error instanceof JqError)) throw error
    }
    if (!any) right(input, emit)
  }

/** `{k: v, …}`: one object per combination of the entries' outputs. */
const object =
  (entries: ReadonlyArray<readonly [Fn, Fn]>): Fn =>
  (input, emit) => {
    const go = (position: number, acc: Record<string, Json>) => {
      if (position === entries.length) return emit({ ...acc })
      const [key, value] = arrayAt(entries, position)
      key(input, (innerKey) => {
        if (typeof innerKey !== "string") return fail(`Object keys must be strings`)
        value(input, (innerValue) => {
          acc[innerKey] = innerValue
          go(position + 1, acc)
          delete acc[innerKey]
        })
      })
    }
    go(0, {})
  }

/** Applies `fn` to each output of `target`. */
const onTarget = (target: Filter, fn: (t: Json, emit: (output: Json) => void) => void): Fn => {
  if (target._tag === "Identity") return fn
  const thunk = compileFilter(target)
  return (input, emit) => thunk(input, (item) => fn(item, emit))
}

type Compilers = { readonly [Tag in Filter["_tag"]]: (f: Extract<Filter, { readonly _tag: Tag }>) => Fn }

/** How each kind of filter compiles. */
const compilers: Compilers = {
  Identity: () => (input, emit) => emit(input),
  Recurse: () => recurse,
  Literal:
    ({ value }) =>
    (_, emit) =>
      emit(value),
  Field: ({ target, name }) => onTarget(target, (value, emit) => emit(index(value, name))),
  Index: (callback) => {
    const target = compileFilter(callback.target)
    const key = compileFilter(callback.index)
    return (input, emit) => target(input, (value) => key(input, (innerKey) => emit(index(value, innerKey))))
  },
  Slice: (callback) => {
    const target = compileFilter(callback.target)
    const from = optional(callback.from)
    const to = optional(callback.to)
    return (input, emit) =>
      target(input, (value) => to(input, (other) => from(input, (innerValue) => emit(slice(value, innerValue, other)))))
  },
  Iterate: ({ target }) => onTarget(target, iterate),
  Try: (callback) =>
    tryFn(compileFilter(callback.body), callback.handler === undefined ? undefined : compileFilter(callback.handler)),
  Pipe: (callback) => {
    const left = compileFilter(callback.left)
    const right = compileFilter(callback.right)
    return (input, emit) => left(input, (item) => right(item, emit))
  },
  Comma: (comma) => {
    const left = compileFilter(comma.left)
    const right = compileFilter(comma.right)
    return (input, emit) => {
      left(input, emit)
      right(input, emit)
    }
  },
  Alternative: (callback) => alternative(compileFilter(callback.left), compileFilter(callback.right)),
  And: (and) => {
    const left = compileFilter(and.left)
    const right = compileFilter(and.right)
    return (input, emit) =>
      left(input, (value) => (truthy(value) ? right(input, (result) => emit(truthy(result))) : emit(false)))
  },
  Or: (callback) => {
    const left = compileFilter(callback.left)
    const right = compileFilter(callback.right)
    return (input, emit) =>
      left(input, (value) => (truthy(value) ? emit(true) : right(input, (result) => emit(truthy(result)))))
  },
  Binary: (callback) => {
    const left = compileFilter(callback.left)
    const right = compileFilter(callback.right)
    const op = binaryOps[callback.op]
    return (input, emit) => right(input, (result) => left(input, (value) => emit(op(value, result))))
  },
  Negate: (negate) => {
    const body = compileFilter(negate.body)
    return (input, emit) =>
      body(input, (item) => emit(typeof item === "number" ? -item : fail(`${describe(item)} cannot be negated`)))
  },
  Array: (callback) => {
    if (callback.body === undefined) return (_, emit) => emit([])
    const body = compileFilter(callback.body)
    return (input, emit) => emit(collect(body, input))
  },
  Object: (callback) =>
    object(callback.entries.map(([key, value]) => [compileFilter(key), compileFilter(value)] as const)),
  If: (callback) => {
    const cond = compileFilter(callback.cond)
    const ok = compileFilter(callback.ok)
    const otherwise = compileFilter(callback.otherwise)
    return (input, emit) => cond(input, (current) => (truthy(current) ? ok(input, emit) : otherwise(input, emit)))
  },
  Call: (call) => builtin(call.name, call.args.map(compileFilter))
}

/** Compiles a syntax tree to a function of an input and a callback. */
export const compileFilter = (callback: Filter): Fn =>
  // SAFETY: `compilers[f._tag]` is the compiler for filters tagged `f._tag`, which `f` is
  (compilers[callback._tag] as (f: Filter) => Fn)(callback)

// -----------------------------------------------------------------------------
// Input and output
// -----------------------------------------------------------------------------

/** How the JSON input is parsed: the interpreter, or one of the compilers. */
export type Backend = "interpreted" | "closure" | "jit" | "wasm"

/** A stream of JSON values separated by optional whitespace, as jq reads. */
const values = <I extends string | Uint8Array>(textParsers: Text.TextParsers<I>) =>
  Parser.terminated(Parser.repeat(jsonGrammar(textParsers)), Parser.eof)

const compiled = <A, E, R, I extends string | Uint8Array>(parser: Parser.Parser<A, E, R, I>, backend: Backend) =>
  backend === "jit"
    ? Compiler.jit(parser)
    : backend === "wasm"
      ? Compiler.wasm(parser)
      : backend === "closure"
        ? Compiler.closure(parser)
        : parser

const stringParsers: Partial<Record<Backend, Parser.Parser<ReadonlyArray<Json>>>> = {}
const utf8Parsers: Partial<Record<Backend, Parser.Parser<ReadonlyArray<Json>, never, never, Uint8Array>>> = {}

/** Parses a stream of JSON values from text or UTF-8 bytes. */
export const parseJson = (input: string | Uint8Array, backend: Backend = "jit"): ReadonlyArray<Json> => {
  if (Predicate.isString(input)) {
    const part = (stringParsers[backend] ??= compiled(Parser.named(values(Text.string), "json"), backend))
    return Parser.parseSync(part, input)
  }
  const parser = (utf8Parsers[backend] ??= compiled(Parser.named(values(Text.utf8), "json"), backend))
  return Parser.parseSync(parser, input)
}

/** jq's output options. */
export interface Options {
  /** `-c`: one value per line, with no whitespace. */
  readonly compact?: boolean | undefined
  /** `-r`: strings printed without quotes. */
  readonly raw?: boolean | undefined
  /** `-n`: run the filter once, on `null`, ignoring the input. */
  readonly nullInput?: boolean | undefined
  /** `-s`: run the filter once, on an array of all the inputs. */
  readonly slurp?: boolean | undefined
  /** `--tab`: indent with tabs. */
  readonly tab?: boolean | undefined
  /** `--indent n`: indent with `n` spaces (default 2). */
  readonly indent?: number | undefined
  /** How the JSON input is parsed (default `jit`). */
  readonly backend?: Backend | undefined
}

/** A parsed and compiled jq program. */
export interface Program {
  readonly filter: Filter
  readonly fn: Fn
}

/** Parses and compiles a jq program. */
export const compile = (source: string): Program => {
  const filter = parseFilter(source)
  return { filter, fn: compileFilter(filter) }
}

/** What a run printed: its outputs, and the runtime errors jq would report on standard error. */
export interface Output {
  /** One output per line, as jq prints them. */
  readonly output: string
  /** One message per input whose filter failed: jq prints what came before, then moves on. */
  readonly errors: ReadonlyArray<string>
}

/** Runs a program over a stream of JSON values, as jq does. */
export const run = (program: Program, input: string | Uint8Array, options: Options = {}): Output => {
  const indent = options.tab ? "\t" : options.compact ? undefined : " ".repeat(options.indent ?? 2)
  const out: Array<string> = []
  const errors: Array<string> = []
  const emit = (value: Json) => {
    out.push(options.raw && typeof value === "string" ? value : (JSON.stringify(value, null, indent) ?? "null"))
  }
  const apply = (value: Json) => {
    try {
      program.fn(value, emit)
    } catch (error) {
      if (!(error instanceof JqError)) throw error
      errors.push(`jq: error: ${error.message}`)
    }
  }
  if (options.nullInput) {
    apply(null)
  } else {
    const inputs = parseJson(input, options.backend)
    if (options.slurp) apply(inputs)
    else for (const value of inputs) apply(value)
  }
  return { output: out.length === 0 ? "" : `${out.join("\n")}\n`, errors }
}

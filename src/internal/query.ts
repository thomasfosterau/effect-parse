/**
 * The query language behind `Syntax.query`: its grammar, written with this
 * package's own parsers, and the matcher.
 *
 * A pattern's children match a subsequence of a node's children, so a search
 * for every match can revisit the same children many times. Each node
 * therefore keeps, per child pattern, the children that match and the matches
 * inside them ({@link Hit}), found once. Searches stop early because a match
 * that fails with fewer children left cannot succeed with fewer still.
 */
import * as Array from "effect/Array"
import * as Predicate from "effect/Predicate"
import * as Result from "effect/Result"
import * as Ascii from "../Ascii.js"
import type { Encoding } from "../Encoding.js"
import type { Input } from "../Input.js"
import * as Parser from "../Parser.js"
import type { SyntaxNode } from "../Syntax.js"
import * as Token from "../Token.js"
import { at as arrayAt, numberAt } from "./array.js"
import type { Green } from "./syntax.js"
import * as text from "./text.js"

// -----------------------------------------------------------------------------
// Patterns
// -----------------------------------------------------------------------------

type Quantifier = "" | "?" | "*" | "+"

/** A pattern for one node, or with a quantifier for several siblings. */
interface Pattern {
  readonly field: string | undefined
  readonly quantifier: Quantifier
  /** The names given to the node itself. */
  readonly captures: ReadonlyArray<string>
  /** Those, and the names given to nodes inside it. */
  readonly names: ReadonlyArray<string>
  readonly form: Form
}

/** What a pattern looks for in a node. */
interface Form {
  /** `undefined` matches any kind. */
  readonly kind: string | undefined
  /** `undefined` matches named and anonymous nodes. */
  readonly named: boolean | undefined
  /** The child patterns. */
  readonly steps: ReadonlyArray<Step>
  /** For `[…]`, the patterns to try in turn; the rest is then unused. */
  readonly alternatives: ReadonlyArray<Pattern> | undefined
}

/**
 * Part of a list of child patterns: quantified ones, which match greedily
 * among the children before the one that `required` matches (or among all
 * the children left, in the last step).
 */
interface Step {
  readonly run: ReadonlyArray<Pattern>
  readonly required: Pattern | undefined
}

/** A captured node. */
export interface Capture<I extends Input> {
  readonly name: string
  readonly node: SyntaxNode<I>
}

type Captures<I extends Input> = ReadonlyArray<Capture<I>>

/** Whether a match is kept, given the text of the nodes captured under a name. */
type QueryPredicate = (textsOf: (name: string) => ReadonlyArray<string>) => boolean

/** A top-level pattern with its predicates. */
interface Definition {
  readonly index: number
  readonly pattern: Pattern
  readonly predicates: ReadonlyArray<QueryPredicate>
}

/** A parsed query. */
export interface Compiled {
  readonly definitions: ReadonlyArray<Definition>
  readonly names: ReadonlyArray<string>
  /** The definitions that can match a node of each kind, filled in on demand. */
  readonly byKind: Map<string, ReadonlyArray<Definition>>
}

/** Groups child patterns into steps, without the optional patterns that capture nothing (they constrain nothing). */
const toSteps = (children: ReadonlyArray<Pattern>): ReadonlyArray<Step> => {
  const steps: Array<Step> = []
  let run: Array<Pattern> = []
  for (const child of children) {
    if (child.quantifier === "") {
      steps.push({ run, required: child })
      run = []
    } else if (child.quantifier === "+" || Array.isReadonlyArrayNonEmpty(child.names)) run.push(child)
  }
  if (Array.isArrayNonEmpty(run)) steps.push({ run, required: undefined })
  return steps
}

// -----------------------------------------------------------------------------
// Grammar
// -----------------------------------------------------------------------------

/** A predicate's argument, and where it is in the query. */
interface Argument {
  readonly isCapture: boolean
  readonly text: string
  readonly at: number
}

interface PredicateCall {
  readonly _tag: "PredicateCall"
  readonly name: string
  readonly at: number
  readonly args: ReadonlyArray<Argument>
}

/** A pattern, with the predicates written inside it, which apply to the whole top-level pattern. */
interface Parsed {
  readonly _tag: "Parsed"
  readonly at: number
  readonly quantifierAt: number
  readonly pattern: Pattern
  readonly calls: ReadonlyArray<PredicateCall>
}

type Formed = Pick<Parsed, "calls"> & { readonly form: Form }

/** What is wrong with a query, and where. */
interface Problem {
  readonly at: number
  readonly message: string
}

const problem = (at: number, message: string): Result.Result<never, Problem> => Result.fail({ at, message })

const textual = (expected: boolean, args: ReadonlyArray<Argument>): QueryPredicate => {
  const left = arrayAt(args, 0).text
  const right = arrayAt(args, 1)
  return (textsOf) => {
    const others = right.isCapture ? textsOf(right.text) : [right.text]
    return textsOf(left).every((value) => others.every((other) => (value === other) === expected))
  }
}

const matching = (expected: boolean, args: ReadonlyArray<Argument>): Result.Result<QueryPredicate, Problem> => {
  const name = arrayAt(args, 0).text
  const source = arrayAt(args, 1)
  if (source.isCapture) return problem(source.at, "expected a regular expression in a string")
  return Result.try({
    try: () => new RegExp(source.text, "u"),
    catch: (entry): Problem => ({
      at: source.at,
      message: Predicate.isError(entry) ? entry.message : "invalid regular expression"
    })
  }).pipe(Result.map((regExp) => (textsOf) => textsOf(name).every((state) => regExp.test(state) === expected)))
}

const membership = (args: ReadonlyArray<Argument>): Result.Result<QueryPredicate, Problem> => {
  const [first, ...rest] = args
  const name = first?.text ?? ""
  const capture = rest.find((arg) => arg.isCapture)
  if (capture !== undefined) return problem(capture.at, "expected a string")
  const allowed = new Set(rest.map((arg) => arg.text))
  return Result.succeed((textsOf) => textsOf(name).every((state) => allowed.has(state)))
}

const predicateNames = "#eq?, #not-eq?, #match?, #not-match? or #any-of?"

const toPredicate = (call: PredicateCall, names: ReadonlyArray<string>): Result.Result<QueryPredicate, Problem> => {
  const { args, name } = call
  const isAnyOf = name === "any-of?"
  if (!isAnyOf && !["eq?", "not-eq?", "match?", "not-match?"].includes(name)) {
    return problem(call.at, `unknown predicate #${name}: expected ${predicateNames}`)
  }
  const first = args[0]
  if (first?.isCapture !== true) return problem(first?.at ?? call.at, `#${name} takes a capture first`)
  if (isAnyOf ? args.length < 2 : args.length !== 2) {
    return problem(call.at, `#${name} takes a capture and ${isAnyOf ? "at least one string" : "one more argument"}`)
  }
  const unknown = args.find((arg) => arg.isCapture && !names.includes(arg.text))
  if (unknown !== undefined) return problem(unknown.at, `the pattern has no capture @${unknown.text}`)
  if (isAnyOf) return membership(args)
  const expected = !name.startsWith("not-")
  return name.endsWith("match?") ? matching(expected, args) : Result.succeed(textual(expected, args))
}

const isNameChar = (character: string): boolean => /[\w.-]/.test(character)

/** The characters that an escape in a string stands for; any other character stands for itself. */
const escapes: ReadonlyMap<string, string> = /*#__PURE__*/ new Map([
  ["n", "\n"],
  ["r", "\r"],
  ["t", "\t"],
  ["0", "\0"]
])

type QueryParser<A> = Parser.Parser<A, string>

/** Fails where `problem` is, once a construct has parsed. */
const checked = <A, B>(self: QueryParser<A>, transform: (a: A) => Result.Result<B, Problem>): QueryParser<B> =>
  Parser.flatMap(self, (value): QueryParser<B> => {
    const result = transform(value)
    return Result.isSuccess(result)
      ? Parser.succeed(result.success)
      : Parser.cut(Parser.failAt(result.failure.at, result.failure.message))
  })

const buildGrammar = (): QueryParser<ReadonlyArray<Definition>> => {
  const trivia = Parser.quiet(
    Parser.repeat(Parser.alt(Ascii.multispace1, Parser.preceded(Token.literal(";"), Token.takeTill("\n"))))
  )
  const lexeme = <A>(queryParser: QueryParser<A>): QueryParser<A> => Parser.terminated(queryParser, trivia)
  const punct = (state: string) => lexeme(Token.literal(state))
  // `.` and `-` can't come first: a lone `.` is an anchor, which is not supported
  const word = (label: string) =>
    Parser.preceded(Parser.not(Token.oneOf(".-")), Token.takeWhile(isNameChar, { min: 1 })).pipe(Parser.expected(label))

  const string = Parser.delimited(
    Token.literal('"'),
    Ascii.escaped(
      Token.takeTill((character: string) => character === '"' || character === "\\" || character === "\n"),
      "\\",
      Parser.map(Token.any, (character) => escapes.get(character) ?? character)
    ),
    Parser.cut(Token.literal('"'))
  ).pipe(lexeme, Parser.expected("string"))
  const capture = lexeme(Parser.preceded(Token.literal("@"), Parser.cut(word("capture name"))))

  const argument = Parser.alt(
    Parser.map(Parser.withSpan(capture), ([text, { start }]): Argument => ({ isCapture: true, text, at: start })),
    Parser.map(Parser.withSpan(string), ([text, { start }]): Argument => ({ isCapture: false, text, at: start }))
  )
  const predicate = Parser.preceded(
    Parser.seq(punct("("), Token.literal("#")),
    Parser.cut(
      Parser.seq(
        Parser.location,
        lexeme(
          Token.takeWhile((character: string) => isNameChar(character) || character === "?" || character === "!", {
            min: 1
          })
        ).pipe(Parser.expected("predicate name")),
        Parser.repeat(argument),
        punct(")")
      )
    )
  ).pipe(Parser.map(([at, name, args]): PredicateCall => ({ _tag: "PredicateCall", name, at: at - 1, args })))

  const pattern: QueryParser<Parsed> = Parser.suspend(() => anyPattern)
  const items = Parser.repeat(Parser.alt(predicate, pattern))
  /** The patterns of a node or group, and all the predicates in it. */
  const contents = Parser.map(items, (list) => {
    const patterns = list.flatMap((item) => (Predicate.isTagged(item, "Parsed") ? [item] : []))
    const calls = list.flatMap((item) => (Predicate.isTagged(item, "Parsed") ? item.calls : [item]))
    return { patterns, calls }
  })

  const leaf = (kind: string | undefined, named: boolean | undefined): Formed => ({
    form: { kind, named, steps: [], alternatives: undefined },
    calls: []
  })
  // `key:` after a parenthesis starts a group, not a node
  const kind = Parser.terminated(lexeme(word("node kind")), Parser.not(Token.literal(":")))
  const node = Parser.seq(Parser.preceded(punct("("), kind), Parser.cut(Parser.terminated(contents, punct(")")))).pipe(
    Parser.map(([name, { calls, patterns }]): Formed => ({
      form: {
        kind: name === "_" ? undefined : name,
        named: true,
        steps: toSteps(patterns.map((parsed) => parsed.pattern)),
        alternatives: undefined
      },
      calls
    }))
  )
  const wildcard = lexeme(Parser.terminated(Token.literal("_"), Parser.not(word("name")))).pipe(
    Parser.map(() => leaf(undefined, undefined))
  )
  const alternatives = checked(
    Parser.preceded(punct("["), Parser.cut(Parser.terminated(Parser.repeat(pattern, { min: 1 }), punct("]")))),
    (list): Result.Result<Formed, Problem> => {
      const quantified = list.find((parsed) => parsed.pattern.quantifier !== "")
      return quantified === undefined
        ? Result.succeed({
            form: { kind: undefined, named: undefined, steps: [], alternatives: list.map((parsed) => parsed.pattern) },
            calls: list.flatMap((parsed) => parsed.calls)
          })
        : problem(quantified.quantifierAt, "an alternative cannot have a quantifier: put it after the `]`")
    }
  )

  const anyPattern: QueryParser<Parsed> = Parser.seq(
    Parser.location,
    Parser.optional(Parser.terminated(lexeme(word("field name")), punct(":"))),
    Parser.alt(
      Parser.map(string, (kind) => leaf(kind, false)),
      wildcard,
      alternatives,
      node
    ),
    Parser.location,
    Parser.optional(lexeme(Token.oneOf("?*+"))),
    Parser.repeat(capture)
  ).pipe(
    Parser.map(([at, field, { calls, form }, quantifierAt, quantifier, captures]): Parsed => {
      const inner =
        form.alternatives ??
        form.steps.flatMap(({ required, run }) => (required === undefined ? run : [...run, required]))
      const names = Array.dedupe([...captures, ...inner.flatMap((part) => part.names)])
      return {
        _tag: "Parsed",
        at,
        quantifierAt,
        // SAFETY: the quantifier parser matches one character of `?*+`
        pattern: { field, quantifier: (quantifier ?? "") as Quantifier, captures, names, form },
        calls
      }
    })
  )

  const group = Parser.seq(
    Parser.location,
    Parser.preceded(Parser.seq(punct("("), Parser.not(kind)), Parser.cut(Parser.terminated(contents, punct(")"))))
  )
  const grouped = checked(group, ([at, { calls, patterns }]): Result.Result<Parsed, Problem> => {
    const [first, second] = patterns
    if (first === undefined) return problem(at, "a group needs a pattern")
    if (second !== undefined) return problem(second.at, "a group holds one pattern: sequences are not supported")
    return Result.succeed({ ...first, calls })
  })
  const definition = checked(
    Parser.alt(grouped, pattern),
    ({ calls, pattern, quantifierAt }): Result.Result<Omit<Definition, "index">, Problem> =>
      pattern.quantifier === ""
        ? Result.all(calls.map((call) => toPredicate(call, pattern.names))).pipe(
            Result.map((predicates) => ({ pattern, predicates }))
          )
        : problem(quantifierAt, "a top-level pattern cannot have a quantifier")
  )
  return Parser.preceded(trivia, Parser.repeat(definition)).pipe(
    Parser.map((list) => list.map((data, index) => ({ ...data, index })))
  )
}

let grammar: QueryParser<ReadonlyArray<Definition>> | undefined

/** Parses a query. The grammar is built on first use, so that programs without queries don't pay for it. */
export const compile = (source: string) =>
  Parser.parse((grammar ??= buildGrammar()), source).pipe(
    Result.map((definitions): Compiled => ({
      definitions,
      names: Array.dedupe(definitions.flatMap((definition) => definition.pattern.names)),
      byKind: new Map()
    }))
  )

// -----------------------------------------------------------------------------
// Matching
// -----------------------------------------------------------------------------

/** Whether a pattern can match a node, going by its kind and field alone. */
const accepts = (pattern: Pattern, green: Green, field: string | undefined): boolean => {
  if (pattern.field !== undefined && pattern.field !== field) return false
  const form = pattern.form
  if (form.alternatives !== undefined)
    return form.alternatives.some((alternative) => accepts(alternative, green, field))
  return (
    (form.kind === undefined || form.kind === green.kind) &&
    (form.named === undefined || form.named === green.named) &&
    (Array.isReadonlyArrayEmpty(form.steps) || Array.isReadonlyArrayNonEmpty(green.children))
  )
}

/** Whether a pattern can match some node of a kind. */
const acceptsKind = ({ form }: Pattern, kind: string): boolean =>
  form.alternatives !== undefined
    ? form.alternatives.some((alternative) => acceptsKind(alternative, kind))
    : form.kind === undefined || form.kind === kind

const definitionsFor = (query: Compiled, kind: string): ReadonlyArray<Definition> => {
  let found = query.byKind.get(kind)
  if (found === undefined) {
    found = query.definitions.filter((definition) => acceptsKind(definition.pattern, kind))
    query.byKind.set(kind, found)
  }
  return found
}

/** A child that a pattern matches, with the matches found so far: at least the first. */
class Hit<I extends Input> {
  constructor(
    readonly index: number,
    readonly first: Captures<I>,
    private readonly found: Array<Captures<I>>,
    private readonly rest: Generator<Captures<I>, void, undefined>
  ) {}

  /** The `i`th match, or `undefined` when there are fewer. */
  match(index: number): Captures<I> | undefined {
    if (index === this.found.length) {
      const next = this.rest.next()
      if (next.done !== true) this.found.push(next.value)
    }
    return this.found[index]
  }
}

/** The index of the first hit at child `index` or later. */
const lowerBound = (hits: ReadonlyArray<Hit<any>>, index: number): number => {
  let lo = 0
  let hi = hits.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (arrayAt(hits, mid).index < index) lo = mid + 1
    else hi = mid
  }
  return lo
}

const sameCaptures = (left: Captures<any>, right: Captures<any>): boolean =>
  left.length === right.length &&
  left.every(
    (capture, index) => capture.name === arrayAt(right, index).name && capture.node === arrayAt(right, index).node
  )

/** The search for one pattern's child patterns among the children of one node. */
class ChildSearch<I extends Input> {
  private readonly hits = new Map<Pattern, ReadonlyArray<Hit<I>>>()

  constructor(
    readonly node: SyntaxNode<I>,
    readonly steps: ReadonlyArray<Step>
  ) {}

  private hitsOf(pattern: Pattern): ReadonlyArray<Hit<I>> {
    const known = this.hits.get(pattern)
    if (known !== undefined) return known
    const { children, fields } = this.node.green
    const out: Array<Hit<I>> = []
    for (let index = 0; index < children.length; index++) {
      if (!accepts(pattern, arrayAt(children, index), fields?.[index])) continue
      const found = matchesAt(pattern, this.node.childView(index))
      const first = found.next()
      if (first.done !== true) out.push(new Hit(index, first.value, [first.value], found))
    }
    this.hits.set(pattern, out)
    return out
  }

  /**
   * Matches quantified patterns greedily, in order, among the children
   * `[from, to)`, leaving each later `+` at least one child. `undefined` when
   * there are too few.
   */
  private fill(run: ReadonlyArray<Pattern>, from: number, to: number): Captures<I> | undefined {
    const limits = new globalThis.Array<number>(run.length)
    let limit = to
    for (let position = run.length - 1; position >= 0; position--) {
      limits[position] = limit
      const pattern = arrayAt(run, position)
      if (pattern.quantifier !== "+") continue
      const hits = this.hitsOf(pattern)
      const last = lowerBound(hits, limit) - 1
      if (last < 0 || arrayAt(hits, last).index < from) return undefined
      limit = arrayAt(hits, last).index
    }
    const out: Array<Capture<I>> = []
    let start = from
    for (let position = 0; position < run.length; position++) {
      const pattern = arrayAt(run, position)
      const hits = this.hitsOf(pattern)
      const end = lowerBound(hits, numberAt(limits, position))
      let index = lowerBound(hits, start)
      const stop = pattern.quantifier === "?" ? Math.min(end, index + 1) : end
      for (; index < stop; index++) {
        const hit = arrayAt(hits, index)
        out.push(...hit.first)
        start = hit.index + 1
      }
    }
    return out
  }

  /** The ways to match one step from child `from` on, each with the child that the next step starts from. */
  private *starts(
    run: ReadonlyArray<Pattern>,
    required: Pattern,
    from: number
  ): Generator<{ readonly captures: Captures<I>; readonly next: number }, void, undefined> {
    const hits = this.hitsOf(required)
    // What the last match of `required` without captures came with: another that adds nothing new is not a new match
    let bare: Captures<I> | undefined
    for (let step = lowerBound(hits, from); step < hits.length; step++) {
      const hit = arrayAt(hits, step)
      const filled = this.fill(run, from, hit.index)
      if (filled === undefined) continue
      for (let index = 0, own = hit.match(0); own !== undefined; own = hit.match(++index)) {
        if (Array.isReadonlyArrayEmpty(own)) {
          if (bare !== undefined && sameCaptures(bare, filled)) continue
          bare = filled
        }
        yield { captures: [...filled, ...own], next: hit.index + 1 }
      }
    }
  }

  /** The matches of the steps from `position` on, among the children from `from` on. */
  *matches(position: number, from: number): Generator<Captures<I>, void, undefined> {
    if (position === this.steps.length) {
      yield []
      return
    }
    const { required, run } = arrayAt(this.steps, position)
    if (required === undefined) {
      const filled = this.fill(run, from, this.node.childCount)
      if (filled !== undefined) yield filled
      return
    }
    for (const { captures, next } of this.starts(run, required, from)) {
      let any = false
      for (const rest of this.matches(position + 1, next)) {
        any = true
        yield [...captures, ...rest]
      }
      // With fewer children left, the later steps can't match either
      if (!any) return
    }
  }
}

/** The captures of each match of a pattern at a node that it {@link accepts}, in document order. */
function* matchesAt<I extends Input>(pattern: Pattern, node: SyntaxNode<I>): Generator<Captures<I>, void, undefined> {
  const own = pattern.captures.map((name): Capture<I> => ({ name, node }))
  const form = pattern.form
  if (form.alternatives === undefined) {
    if (Array.isReadonlyArrayEmpty(form.steps)) yield own
    else for (const inner of new ChildSearch(node, form.steps).matches(0, 0)) yield [...own, ...inner]
    return
  }
  for (const alternative of form.alternatives) {
    if (!accepts(alternative, node.green, node.fieldName)) continue
    let any = false
    for (const inner of matchesAt(alternative, node)) {
      any = true
      yield [...own, ...inner]
    }
    if (any) return
  }
}

/**
 * Whether a node overlaps `[from, to)`. An empty range or node overlaps what
 * it touches, so that a range left by a deletion finds the nodes around it.
 */
const overlaps = (start: number, end: number, from: number, to: number): boolean =>
  start === end || from === to ? start <= to && end >= from : start < to && end > from

/** Pushes the children that overlap `[from, to)` and may matter to the query, last first. */
const pushChildren = <I extends Input>(
  query: Compiled,
  node: SyntaxNode<I>,
  from: number,
  to: number,
  stack: Array<SyntaxNode<I>>
): void => {
  const { children, offsets } = node.green
  const startOf = (index: number) => node.start + numberAt(offsets, index)
  // The last child that starts at or before `to`
  let lo = 0
  let hi = children.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (startOf(mid) <= to) lo = mid + 1
    else hi = mid
  }
  for (let index = lo - 1; index >= 0; index--) {
    const start = startOf(index)
    const end = start + arrayAt(children, index).width
    if (end < from) return
    if (!overlaps(start, end, from, to)) continue
    const child = arrayAt(children, index)
    if (
      Array.isReadonlyArrayNonEmpty(child.children) ||
      Array.isReadonlyArrayNonEmpty(definitionsFor(query, child.kind))
    )
      stack.push(node.childView(index))
  }
}

/** A match of the `pattern`th top-level pattern. */
export interface Match<I extends Input> {
  readonly pattern: number
  readonly captures: Captures<I>
}

/** The input a node spans, as predicates compare it. */
const textOf = (node: SyntaxNode<any>, encoding: Encoding<Uint8Array>): string => {
  const input: Input = node.tree.input
  if (Predicate.isString(input)) return input.slice(node.start, node.end)
  if (input instanceof Uint8Array) return text.lenientText(encoding, input, node.start, node.end)
  return input.slice(node.start, node.end).join("")
}

/**
 * The matches whose outermost node overlaps `[from, to)`: in document order
 * of that node, then in the order of the patterns. Visits only nodes that
 * overlap the range, and the descendants that a pattern matching one of them
 * looks at.
 */
export function* run<I extends Input>(
  query: Compiled,
  root: SyntaxNode<I>,
  from: number,
  to: number,
  encoding: Encoding<Uint8Array>
): Generator<Match<I>, void, undefined> {
  const stack = overlaps(root.start, root.end, from, to) ? [root] : []
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    for (const { index, pattern, predicates } of definitionsFor(query, node.kind)) {
      if (!accepts(pattern, node.green, node.fieldName)) continue
      for (const captures of matchesAt(pattern, node)) {
        const textsOf = (name: string) =>
          captures.flatMap((capture) => (capture.name === name ? [textOf(capture.node, encoding)] : []))
        if (predicates.every((predicate) => predicate(textsOf))) yield { pattern: index, captures }
      }
    }
    pushChildren(query, node, from, to, stack)
  }
}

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
import * as Arr from "effect/Array"
import * as P from "effect/Predicate"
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
type Predicate = (textsOf: (name: string) => ReadonlyArray<string>) => boolean

/** A top-level pattern with its predicates. */
interface Definition {
  readonly index: number
  readonly pattern: Pattern
  readonly predicates: ReadonlyArray<Predicate>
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
    } else if (child.quantifier === "+" || Arr.isReadonlyArrayNonEmpty(child.names)) run.push(child)
  }
  if (Arr.isArrayNonEmpty(run)) steps.push({ run, required: undefined })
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

const textual = (expected: boolean, args: ReadonlyArray<Argument>): Predicate => {
  const left = arrayAt(args, 0).text
  const right = arrayAt(args, 1)
  return (textsOf) => {
    const others = right.isCapture ? textsOf(right.text) : [right.text]
    return textsOf(left).every((a) => others.every((b) => (a === b) === expected))
  }
}

const matching = (expected: boolean, args: ReadonlyArray<Argument>): Result.Result<Predicate, Problem> => {
  const name = arrayAt(args, 0).text
  const source = arrayAt(args, 1)
  if (source.isCapture) return problem(source.at, "expected a regular expression in a string")
  return Result.try({
    try: () => new RegExp(source.text, "u"),
    catch: (e): Problem => ({ at: source.at, message: P.isError(e) ? e.message : "invalid regular expression" })
  }).pipe(Result.map((regExp) => (textsOf) => textsOf(name).every((s) => regExp.test(s) === expected)))
}

const membership = (args: ReadonlyArray<Argument>): Result.Result<Predicate, Problem> => {
  const [first, ...rest] = args
  const name = first?.text ?? ""
  const capture = rest.find((arg) => arg.isCapture)
  if (capture !== undefined) return problem(capture.at, "expected a string")
  const allowed = new Set(rest.map((arg) => arg.text))
  return Result.succeed((textsOf) => textsOf(name).every((s) => allowed.has(s)))
}

const predicateNames = "#eq?, #not-eq?, #match?, #not-match? or #any-of?"

const toPredicate = (call: PredicateCall, names: ReadonlyArray<string>): Result.Result<Predicate, Problem> => {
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

const isNameChar = (c: string): boolean => /[\w.-]/.test(c)

/** The characters that an escape in a string stands for; any other character stands for itself. */
const escapes: ReadonlyMap<string, string> = /*#__PURE__*/ new Map([
  ["n", "\n"],
  ["r", "\r"],
  ["t", "\t"],
  ["0", "\0"]
])

type QueryParser<A> = Parser.Parser<A, string>

/** Fails where `problem` is, once a construct has parsed. */
const checked = <A, B>(self: QueryParser<A>, f: (a: A) => Result.Result<B, Problem>): QueryParser<B> =>
  Parser.flatMap(self, (a): QueryParser<B> => {
    const result = f(a)
    return Result.isSuccess(result)
      ? Parser.succeed(result.success)
      : Parser.cut(Parser.failAt(result.failure.at, result.failure.message))
  })

const buildGrammar = (): QueryParser<ReadonlyArray<Definition>> => {
  const trivia = Parser.quiet(
    Parser.repeat(Parser.alt(Ascii.multispace1, Parser.preceded(Token.literal(";"), Token.takeTill("\n"))))
  )
  const lexeme = <A>(p: QueryParser<A>): QueryParser<A> => Parser.terminated(p, trivia)
  const punct = (s: string) => lexeme(Token.literal(s))
  // `.` and `-` can't come first: a lone `.` is an anchor, which is not supported
  const word = (label: string) =>
    Parser.preceded(Parser.not(Token.oneOf(".-")), Token.takeWhile(isNameChar, { min: 1 })).pipe(Parser.expected(label))

  const string = Parser.delimited(
    Token.literal('"'),
    Ascii.escaped(
      Token.takeTill((c: string) => c === '"' || c === "\\" || c === "\n"),
      "\\",
      Parser.map(Token.any, (c) => escapes.get(c) ?? c)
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
        lexeme(Token.takeWhile((c: string) => isNameChar(c) || c === "?" || c === "!", { min: 1 })).pipe(
          Parser.expected("predicate name")
        ),
        Parser.repeat(argument),
        punct(")")
      )
    )
  ).pipe(Parser.map(([at, name, args]): PredicateCall => ({ _tag: "PredicateCall", name, at: at - 1, args })))

  const pattern: QueryParser<Parsed> = Parser.suspend(() => anyPattern)
  const items = Parser.repeat(Parser.alt(predicate, pattern))
  /** The patterns of a node or group, and all the predicates in it. */
  const contents = Parser.map(items, (list) => {
    const patterns = list.flatMap((item) => (P.isTagged(item, "Parsed") ? [item] : []))
    const calls = list.flatMap((item) => (P.isTagged(item, "Parsed") ? item.calls : [item]))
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
        steps: toSteps(patterns.map((p) => p.pattern)),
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
      const quantified = list.find((p) => p.pattern.quantifier !== "")
      return quantified === undefined
        ? Result.succeed({
            form: { kind: undefined, named: undefined, steps: [], alternatives: list.map((p) => p.pattern) },
            calls: list.flatMap((p) => p.calls)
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
      const names = Arr.dedupe([...captures, ...inner.flatMap((p) => p.names)])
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
    Parser.map((list) => list.map((d, index) => ({ ...d, index })))
  )
}

let grammar: QueryParser<ReadonlyArray<Definition>> | undefined

/** Parses a query. The grammar is built on first use, so that programs without queries don't pay for it. */
export const compile = (source: string) =>
  Parser.parse((grammar ??= buildGrammar()), source).pipe(
    Result.map((definitions): Compiled => ({
      definitions,
      names: Arr.dedupe(definitions.flatMap((d) => d.pattern.names)),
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
  if (form.alternatives !== undefined) return form.alternatives.some((p) => accepts(p, green, field))
  return (
    (form.kind === undefined || form.kind === green.kind) &&
    (form.named === undefined || form.named === green.named) &&
    (Arr.isReadonlyArrayEmpty(form.steps) || Arr.isReadonlyArrayNonEmpty(green.children))
  )
}

/** Whether a pattern can match some node of a kind. */
const acceptsKind = ({ form }: Pattern, kind: string): boolean =>
  form.alternatives !== undefined
    ? form.alternatives.some((p) => acceptsKind(p, kind))
    : form.kind === undefined || form.kind === kind

const definitionsFor = (query: Compiled, kind: string): ReadonlyArray<Definition> => {
  let found = query.byKind.get(kind)
  if (found === undefined) {
    found = query.definitions.filter((d) => acceptsKind(d.pattern, kind))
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
  match(i: number): Captures<I> | undefined {
    if (i === this.found.length) {
      const next = this.rest.next()
      if (next.done !== true) this.found.push(next.value)
    }
    return this.found[i]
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

const sameCaptures = (a: Captures<any>, b: Captures<any>): boolean =>
  a.length === b.length && a.every((c, i) => c.name === arrayAt(b, i).name && c.node === arrayAt(b, i).node)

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
    for (let i = 0; i < children.length; i++) {
      if (!accepts(pattern, arrayAt(children, i), fields?.[i])) continue
      const found = matchesAt(pattern, this.node.childView(i))
      const first = found.next()
      if (first.done !== true) out.push(new Hit(i, first.value, [first.value], found))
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
    const limits = new Array<number>(run.length)
    let limit = to
    for (let k = run.length - 1; k >= 0; k--) {
      limits[k] = limit
      const pattern = arrayAt(run, k)
      if (pattern.quantifier !== "+") continue
      const hits = this.hitsOf(pattern)
      const last = lowerBound(hits, limit) - 1
      if (last < 0 || arrayAt(hits, last).index < from) return undefined
      limit = arrayAt(hits, last).index
    }
    const out: Array<Capture<I>> = []
    let start = from
    for (let k = 0; k < run.length; k++) {
      const pattern = arrayAt(run, k)
      const hits = this.hitsOf(pattern)
      const end = lowerBound(hits, numberAt(limits, k))
      let i = lowerBound(hits, start)
      const stop = pattern.quantifier === "?" ? Math.min(end, i + 1) : end
      for (; i < stop; i++) {
        const hit = arrayAt(hits, i)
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
    for (let h = lowerBound(hits, from); h < hits.length; h++) {
      const hit = arrayAt(hits, h)
      const filled = this.fill(run, from, hit.index)
      if (filled === undefined) continue
      for (let i = 0, own = hit.match(0); own !== undefined; own = hit.match(++i)) {
        if (Arr.isReadonlyArrayEmpty(own)) {
          if (bare !== undefined && sameCaptures(bare, filled)) continue
          bare = filled
        }
        yield { captures: [...filled, ...own], next: hit.index + 1 }
      }
    }
  }

  /** The matches of the steps from `k` on, among the children from `from` on. */
  *matches(k: number, from: number): Generator<Captures<I>, void, undefined> {
    if (k === this.steps.length) {
      yield []
      return
    }
    const { required, run } = arrayAt(this.steps, k)
    if (required === undefined) {
      const filled = this.fill(run, from, this.node.childCount)
      if (filled !== undefined) yield filled
      return
    }
    for (const { captures, next } of this.starts(run, required, from)) {
      let any = false
      for (const rest of this.matches(k + 1, next)) {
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
    if (Arr.isReadonlyArrayEmpty(form.steps)) yield own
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
  const startOf = (i: number) => node.start + numberAt(offsets, i)
  // The last child that starts at or before `to`
  let lo = 0
  let hi = children.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (startOf(mid) <= to) lo = mid + 1
    else hi = mid
  }
  for (let i = lo - 1; i >= 0; i--) {
    const start = startOf(i)
    const end = start + arrayAt(children, i).width
    if (end < from) return
    if (!overlaps(start, end, from, to)) continue
    const child = arrayAt(children, i)
    if (Arr.isReadonlyArrayNonEmpty(child.children) || Arr.isReadonlyArrayNonEmpty(definitionsFor(query, child.kind)))
      stack.push(node.childView(i))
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
  if (P.isString(input)) return input.slice(node.start, node.end)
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
        const textsOf = (name: string) => captures.flatMap((c) => (c.name === name ? [textOf(c.node, encoding)] : []))
        if (predicates.every((predicate) => predicate(textsOf))) yield { pattern: index, captures }
      }
    }
    pushChildren(query, node, from, to, stack)
  }
}

/**
 * Concrete syntax trees and incremental parsing, in the spirit of
 * [Tree-sitter](https://tree-sitter.github.io).
 *
 * Mark the rules of a grammar that should appear in the tree with
 * {@link node} (and, optionally, {@link token} and {@link field}). Outside
 * this module the marks change nothing: `Parser.parse` returns the same
 * values, and compiled parsers compile them away. {@link parse} runs the
 * grammar and returns a {@link Tree}: a tree of {@link SyntaxNode}s with
 * spans, parents and siblings, to search by position (`descendantAt`) or walk
 * with a {@link TreeCursor}. Each node also carries the value its parser
 * returned.
 *
 * Like Tree-sitter, a syntax parse always produces a tree. Failures handled
 * by `Parser.resumeAfter` and `Parser.retryAfter` become `ERROR` nodes over
 * the input they skipped, and so does any input after a fatal failure.
 *
 * After an edit, {@link reparse} (or {@link replace}) parses the new input
 * reusing every node of the old tree whose input is unchanged: only the
 * nodes that enclose the edit, or looked at the edited input, are parsed
 * again, and each reused node is stepped over whole.
 *
 * To find nodes by their structure, write a {@link query} in Tree-sitter's
 * query language and run it with {@link matches} or {@link captures}.
 *
 * @example
 * ```ts
 * import { Ascii, Parser, Syntax, Token } from "@thomasfosterau/effect-parse"
 * import * as Option from "effect/Option"
 *
 * const ws = Ascii.multispace0
 * const number = Syntax.node(Ascii.decInt, "number")
 * const list = Syntax.node(
 *   Parser.delimited(
 *     Token.literal("["),
 *     Parser.separated(Parser.delimited(ws, number, ws), Token.literal(",")),
 *     Token.literal("]")
 *   ),
 *   "list"
 * )
 *
 * const tree = Syntax.parse(list, "[1, 2, 3]")
 * String(tree.root) // "(list (number) (number) (number))"
 * tree.root.descendantAt(4).text // "2"
 *
 * const edited = Syntax.replace(tree, 4, 5, "20") // "[1, 20, 3]"
 * Option.map(edited.root.namedChild(1), (node) => node.value) // Option.some(20)
 * edited.reused // 2: only "20" was parsed again
 * ```
 *
 * @since 0.2.0
 */
import * as Array from "effect/Array"
import * as Order from "effect/Order"
import * as String from "effect/String"
import * as Predicate from "effect/Predicate"
import * as Context from "effect/Context"
import { dual } from "effect/Function"
import * as Option from "effect/Option"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import type { Input, Slice, Source } from "./Input.js"
import { Fail, fromSource, State } from "./Input.js"
import type { Encoding } from "./Encoding.js"
import { utf8 } from "./Encoding.js"
import * as ParseError from "./ParseError.js"
import { checkCount, labelOf, nodeOf } from "./internal/node.js"
import { Key } from "./internal/key.js"
import * as Q from "./internal/query.js"
import * as Stack from "./internal/stack.js"
import type { ErrorInfo, Green, Previous, Segment } from "./internal/syntax.js"
import { absolute, errorKind, SyntaxBuilder } from "./internal/syntax.js"
import type { Parser } from "./Parser.js"
import { described, isParser } from "./Parser.js"

import { at as arrayAt, lastAtMost, numberAt } from "./internal/array.js"
// -----------------------------------------------------------------------------
// Grammar annotations
// -----------------------------------------------------------------------------

const syntaxNode = <A, E, R, I extends Input>(
  self: Parser<A, E, R, I>,
  kind: string,
  named: boolean
): Parser<A, E, R, I> => {
  const step = self.step
  // Identifies the nodes this parser builds, so a reparse can reuse them
  const key = new Key()
  return described<A, E, R, I>(
    (state) => {
      const builder = state.syntax
      return builder === undefined ? step(state) : builder.node(state, step, key, kind, named)
    },
    labelOf(self),
    { _tag: "Syntax", self, kind, named }
  )
}

/**
 * Marks a parser as a rule of the syntax tree: in a {@link parse}, each
 * match becomes a named node of the given kind, spanning the input it
 * consumed, with the nodes built inside it as children and its output as
 * its `value`. Outside {@link parse}, the parser is unchanged.
 *
 * A match that consumes nothing adds no node (as in Tree-sitter, where rules
 * can't match the empty string).
 *
 * For {@link reparse} to reuse a node, its parser's output must depend only
 * on the input from where the node starts: not on services, on state kept
 * in closures, or on absolute offsets (`Parser.location`, `Parser.span`),
 * which are not updated when the node moves. Use the node's `start` and
 * `end` instead. The columns and layout parsers of the `Lexer` module are
 * safe to use: a node is parsed again when its indentation changes.
 *
 * @since 0.2.0
 * @category annotations
 */
export const node: {
  (kind: string): <A, E, R, I extends Input>(self: Parser<A, E, R, I>) => Parser<A, E, R, I>
  <A, E, R, I extends Input>(self: Parser<A, E, R, I>, kind: string): Parser<A, E, R, I>
} = /*#__PURE__*/ dual(2, <A, E, R, I extends Input>(self: Parser<A, E, R, I>, kind: string): Parser<A, E, R, I> =>
  syntaxNode(self, kind, true)
)

/**
 * Like {@link node}, but builds an *anonymous* node, Tree-sitter's name for
 * punctuation and keywords: anonymous nodes are left out of
 * `namedChildren` and of the tree's printed form. The kind defaults to the
 * literal for a `Token.literal` of a string, and to the parser's name
 * otherwise.
 *
 * @example
 * ```ts
 * import { Syntax, Token } from "@thomasfosterau/effect-parse"
 *
 * const comma = Syntax.token(Token.literal(",")) // kind ","
 * ```
 *
 * @since 0.2.0
 * @category annotations
 */
export const token: {
  (kind?: string): <A, E, R, I extends Input>(self: Parser<A, E, R, I>) => Parser<A, E, R, I>
  <A, E, R, I extends Input>(self: Parser<A, E, R, I>, kind?: string): Parser<A, E, R, I>
} = /*#__PURE__*/ dual(
  (args) => isParser(args[0]),
  <A, E, R, I extends Input>(self: Parser<A, E, R, I>, kind?: string): Parser<A, E, R, I> =>
    syntaxNode(self, kind ?? defaultTokenKind(self), false)
)

const defaultTokenKind = (self: Parser.Any): string => {
  const nodeOfResult = nodeOf(self)
  if (Predicate.isTagged(nodeOfResult, "Literal") && Predicate.isString(nodeOfResult.literal) && !nodeOfResult.caseless)
    return nodeOfResult.literal
  return labelOf(self) ?? "token"
}

/**
 * Gives the nodes built by a parser a field name in their parent, like
 * Tree-sitter's `field(name, rule)`: find them with `childByField` and
 * `childrenByField`. Outside {@link parse}, the parser is unchanged.
 *
 * @example
 * ```ts
 * import { Ascii, Parser, Syntax, Token } from "@thomasfosterau/effect-parse"
 * import * as Option from "effect/Option"
 *
 * const name = Syntax.node(Ascii.alpha1, "name")
 * const number = Syntax.node(Ascii.decInt, "number")
 * const pair = Syntax.node(
 *   Parser.separatedPair(Syntax.field(name, "key"), Token.literal("="), Syntax.field(number, "value")),
 *   "pair"
 * )
 * Option.map(Syntax.parse(pair, "x=1").root.childByField("value"), (node) => node.value) // Option.some(1)
 * ```
 *
 * @since 0.2.0
 * @category annotations
 */
export const field: {
  (name: string): <A, E, R, I extends Input>(self: Parser<A, E, R, I>) => Parser<A, E, R, I>
  <A, E, R, I extends Input>(self: Parser<A, E, R, I>, name: string): Parser<A, E, R, I>
} = /*#__PURE__*/ dual(2, <A, E, R, I extends Input>(self: Parser<A, E, R, I>, name: string): Parser<A, E, R, I> => {
  const step = self.step
  return described<A, E, R, I>(
    (state) => {
      const builder = state.syntax
      return builder === undefined ? step(state) : builder.field(state, step, name)
    },
    labelOf(self),
    { _tag: "Syntax", self, kind: undefined, named: false }
  )
})

// -----------------------------------------------------------------------------
// Trees
// -----------------------------------------------------------------------------

/**
 * The kind of the nodes that stand for input that could not be parsed.
 *
 * @since 0.2.0
 * @category models
 */
export const ERROR: "ERROR" = errorKind

/**
 * An edit to an input, as Tree-sitter's `TSInputEdit`: the input
 * `[start, oldEnd)` was replaced by `[start, newEnd)`. Offsets are in the
 * input's units (UTF-16 code units for strings, bytes, elements).
 *
 * @since 0.2.0
 * @category models
 */
export interface Edit {
  readonly start: number
  readonly oldEnd: number
  readonly newEnd: number
}

/**
 * Options for {@link parse}.
 *
 * @since 0.2.0
 * @category models
 */
export interface ParseOptions {
  /**
   * The kind of the root node, when the grammar itself is not a
   * {@link node}. Defaults to `"document"`.
   */
  readonly kind?: string
  /**
   * For {@link reparse}: how many input units custom parsers may read past
   * the furthest position they move the cursor to or record a failure at,
   * besides one token there. Defaults to 0, which is right for the built-in
   * parsers, and for custom parsers (`Parser.make`) that only read past
   * where they stop to see that the token there doesn't match.
   *
   * A node is reused only when the input its parse looked at is unchanged.
   * Built-in parsers that read further, such as a literal that fails part
   * way or `Token.takeUntil`, record how far they read.
   */
  readonly lookahead?: number
}

/**
 * Options for {@link parse} with a parser that requires services.
 *
 * @since 0.2.0
 * @category models
 */
export interface ParseOptionsWithContext<R> extends ParseOptions {
  readonly context: Context.Context<R>
}

interface Config {
  readonly kind: string
  readonly inner: Parser.Any
  readonly lookahead: number
  readonly context: Context.Context<never> | undefined
}

/**
 * The result of a {@link parse}: a syntax tree over the whole input, the
 * grammar's output, and the errors met on the way.
 *
 * @since 0.2.0
 * @category models
 */
export class Tree<out A, out E = never, I extends Input = string> {
  /** The root node. It always spans the whole input. */
  readonly root: SyntaxNode<I>
  private lines: Array<number> | undefined
  private errorList: ReadonlyArray<ParseError.ParseError<E>> | undefined

  /** @internal */
  constructor(
    /** The input the tree was parsed from. */
    readonly input: I,
    /** The grammar's output: `none` when the parse failed. */
    readonly value: Option.Option<A>,
    /** How many nodes were reused from the previous tree by {@link reparse}. */
    readonly reused: number,
    /** @internal */
    readonly green: Green,
    /** @internal */
    readonly config: Config,
    /** @internal */
    readonly encoding: Encoding<Uint8Array> | undefined
  ) {
    this.root = new SyntaxNode(this, green, 0, undefined, 0)
  }

  /**
   * Every error of the parse, in input order: the failures recovered by
   * `Parser.resumeAfter` and `Parser.retryAfter`, then the fatal one, if
   * the parse failed. Each one belongs to an `ERROR` node.
   */
  get errors(): ReadonlyArray<ParseError.ParseError<E>> {
    if (this.errorList === undefined) {
      const out: Array<ParseError.ParseError<E>> = []
      const visit = (green: Green, start: number) => {
        if (!green.hasError) return
        if (green.error !== undefined) out.push(this.toError(green.error, start))
        for (let index = 0; index < green.children.length; index++)
          visit(arrayAt(green.children, index), start + numberAt(green.offsets, index))
      }
      visit(this.green, 0)
      this.errorList = out
    }
    return this.errorList
  }

  /** Whether the tree has any `ERROR` node. */
  get hasErrors(): boolean {
    return this.green.hasError
  }

  /** The smallest node containing `[start, end)` (see {@link SyntaxNode.descendantAt}). */
  descendantAt(start: number, end?: number): SyntaxNode<I> {
    return this.root.descendantAt(start, end)
  }

  /** A cursor at the root. */
  walk(): TreeCursor<I> {
    return new TreeCursor(this.root)
  }

  /**
   * The 1-based line and column (in code points) of an offset, as in
   * `ParseError`. Lines of a string input are indexed once, so lookups take
   * logarithmic time.
   */
  lineColumn(offset: number): ParseError.LineColumn {
    const input = this.input
    if (!Predicate.isString(input)) return ParseError.lineColumn(input, offset, this.encoding)
    let lines = this.lines
    if (lines === undefined) {
      lines = [0]
      for (let index = input.indexOf("\n"); index >= 0; index = input.indexOf("\n", index + 1)) lines.push(index + 1)
      this.lines = lines
    }
    const at = Math.max(0, Math.min(offset, input.length))
    const line = lastAtMost(lines, at)
    const lineStart = numberAt(lines, line)
    return { line: line + 1, column: ParseError.lineColumn(input.slice(lineStart, at), at - lineStart).column }
  }

  /** The root's S-expression (see {@link SyntaxNode.toString}). */
  toString(): string {
    return this.root.toString()
  }

  /** @internal */
  toError(error: ErrorInfo, start: number): ParseError.ParseError<E> {
    return ParseError.fromFailure<E>(this.input, absolute(error.failure, start), error.mode, this.encoding)
  }
}

/**
 * What `JSON.stringify` writes for a {@link SyntaxNode}: its kind and span.
 *
 * @since 0.5.0
 * @category models
 */
export interface SyntaxNodeJson {
  readonly kind: string
  readonly start: number
  readonly end: number
}

/**
 * A node of a syntax tree: its kind, span and value, and its place in the
 * tree. Nodes are views built on demand; two views of the same node are
 * different objects but have the same `start`, `end` and `kind`.
 *
 * @since 0.2.0
 * @category models
 */
export class SyntaxNode<I extends Input = string> {
  private childList: ReadonlyArray<SyntaxNode<I>> | undefined

  /** @internal */
  constructor(
    /** The tree this node belongs to. */
    readonly tree: Tree<unknown, unknown, I>,
    /** @internal */
    readonly green: Green,
    /** The offset where the node starts. */
    readonly start: number,
    /** @internal */
    readonly parentNode: SyntaxNode<I> | undefined,
    /** The node's index among its parent's children. */
    readonly index: number
  ) {}

  /** The node's kind: the name given to {@link node} or {@link token}, or `"ERROR"`. */
  get kind(): string {
    return this.green.kind
  }

  /** `false` for the anonymous nodes built by {@link token}. */
  get named(): boolean {
    return this.green.named
  }

  /** The parent node; `None` for the root. */
  get parent(): Option.Option<SyntaxNode<I>> {
    return Option.fromUndefinedOr(this.parentNode)
  }

  /** The field name given by {@link field}, if any. */
  get field(): Option.Option<string> {
    return Option.fromUndefinedOr(this.fieldName)
  }

  /** @internal */
  get fieldName(): string | undefined {
    return this.parentNode?.green.fields?.[this.index]
  }

  /** The offset where the node ends (exclusive). */
  get end(): number {
    return this.start + this.green.width
  }

  /** The number of input units the node spans. */
  get length(): number {
    return this.green.width
  }

  /** The output of the node's parser (`undefined` for `ERROR` nodes, and for a root that failed). */
  get value(): unknown {
    return this.green.value
  }

  /** The input the node spans. */
  get text(): Slice<I> {
    const input: Input = this.tree.input
    // SAFETY: a `subarray` of a `Uint8Array`, or a `slice` of a string or array, has the input's own kind, `Slice<I>`
    return (
      input instanceof Uint8Array ? input.subarray(this.start, this.end) : input.slice(this.start, this.end)
    ) as Slice<I>
  }

  /** Whether this is an `ERROR` node. */
  get isError(): boolean {
    return this.green.error !== undefined
  }

  /** Whether this node or a descendant is an `ERROR` node. */
  get hasError(): boolean {
    return this.green.hasError
  }

  /** For an `ERROR` node, the error it stands for. */
  get error(): Option.Option<ParseError.ParseError<unknown>> {
    const error = this.green.error
    return error === undefined ? Option.none() : Option.some(this.tree.toError(error, this.start))
  }

  /** The child nodes, named and anonymous, in input order. */
  get children(): ReadonlyArray<SyntaxNode<I>> {
    if (this.childList === undefined) {
      const green = this.green
      const out = new globalThis.Array<SyntaxNode<I>>(green.children.length)
      for (let index = 0; index < out.length; index++) out[index] = this.makeChild(index)
      this.childList = out
    }
    return this.childList
  }

  /** The number of children. */
  get childCount(): number {
    return this.green.children.length
  }

  /** The child at `index` (negative indices count from the end). */
  child(index: number): Option.Option<SyntaxNode<I>> {
    return Option.fromUndefinedOr(this.childOrUndefined(index))
  }

  /** @internal */
  childOrUndefined(index: number): SyntaxNode<I> | undefined {
    const count = this.green.children.length
    const sum = index < 0 ? count + index : index
    return sum >= 0 && sum < count ? this.children[sum] : undefined
  }

  /** The named children. */
  get namedChildren(): ReadonlyArray<SyntaxNode<I>> {
    return this.children.filter((child) => child.named)
  }

  /** The named child at `index`. */
  namedChild(index: number): Option.Option<SyntaxNode<I>> {
    return Option.fromUndefinedOr(this.namedChildren[index])
  }

  /** The first child with the given field name. */
  childByField(name: string): Option.Option<SyntaxNode<I>> {
    const found = this.green.fields?.indexOf(name) ?? -1
    return found < 0 ? Option.none() : Option.some(arrayAt(this.children, found))
  }

  /** The children with the given field name. */
  childrenByField(name: string): ReadonlyArray<SyntaxNode<I>> {
    const fields = this.green.fields
    if (fields === undefined) return []
    return this.children.filter((_, index) => fields[index] === name)
  }

  /** The next sibling, named or anonymous. */
  get nextSibling(): Option.Option<SyntaxNode<I>> {
    return Option.fromUndefinedOr(this.nextSiblingNode)
  }

  /** @internal */
  get nextSiblingNode(): SyntaxNode<I> | undefined {
    return this.parentNode?.children[this.index + 1]
  }

  /** The previous sibling, named or anonymous. */
  get previousSibling(): Option.Option<SyntaxNode<I>> {
    return Option.fromUndefinedOr(this.previousSiblingNode)
  }

  /** @internal */
  get previousSiblingNode(): SyntaxNode<I> | undefined {
    return this.index > 0 ? this.parentNode?.children[this.index - 1] : undefined
  }

  /** The next named sibling. */
  get nextNamedSibling(): Option.Option<SyntaxNode<I>> {
    const siblings = this.parentNode?.children ?? []
    for (let index = this.index + 1; index < siblings.length; index++)
      if (arrayAt(siblings, index).named) return Option.some(arrayAt(siblings, index))
    return Option.none()
  }

  /** The previous named sibling. */
  get previousNamedSibling(): Option.Option<SyntaxNode<I>> {
    const siblings = this.parentNode?.children ?? []
    for (let index = this.index - 1; index >= 0; index--)
      if (arrayAt(siblings, index).named) return Option.some(arrayAt(siblings, index))
    return Option.none()
  }

  /**
   * The index of the child containing the input unit at `offset`, or -1.
   * Takes logarithmic time.
   */
  childIndexAt(offset: number): number {
    const green = this.green
    const offsets = green.offsets
    const rel = offset - this.start
    let lo = 0
    let hi = offsets.length - 1
    let found = -1
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      if (numberAt(offsets, mid) <= rel) {
        found = mid
        lo = mid + 1
      } else {
        hi = mid - 1
      }
    }
    // Skip back over empty `ERROR` nodes at `offset`
    while (found >= 0 && arrayAt(green.children, found).width === 0 && numberAt(offsets, found) === rel) found--
    return found >= 0 && rel < numberAt(offsets, found) + arrayAt(green.children, found).width ? found : -1
  }

  /** The child containing the input unit at `offset`. */
  childAt(offset: number): Option.Option<SyntaxNode<I>> {
    return Option.fromUndefinedOr(this.childAtOrUndefined(offset))
  }

  /** @internal */
  childAtOrUndefined(offset: number): SyntaxNode<I> | undefined {
    const index = this.childIndexAt(offset)
    return index < 0 ? undefined : this.children[index]
  }

  /**
   * The smallest node, this one or a descendant, that contains
   * `[start, end)` (Tree-sitter's `descendant_for_byte_range`). With only
   * `start`, the deepest node containing the input unit at `start`. Takes
   * time proportional to the depth of the tree times the logarithm of the
   * number of children.
   */
  descendantAt(start: number, end: number = start + 1): SyntaxNode<I> {
    return descendantOf(this, start, end)
  }

  /** Like {@link descendantAt}, but only stops at named nodes. */
  namedDescendantAt(start: number, end: number = start + 1): SyntaxNode<I> {
    let node: SyntaxNode<I> = this.descendantAt(start, end)
    // Every node below `this` has a parent, so the walk stops at `this` at the latest
    while (!node.named && node !== this) node = node.parentNode ?? this
    return node
  }

  /** This node and its descendants, in pre-order. */
  *descendants(): Generator<SyntaxNode<I>, void, undefined> {
    const cursor = this.walk()
    while (true) {
      yield cursor.node
      if (cursor.gotoFirstChild()) continue
      while (!cursor.gotoNextSibling()) {
        if (!cursor.gotoParent()) return
      }
    }
  }

  /** The descendants of the given kind, in pre-order. */
  *descendantsOfKind(kind: string): Generator<SyntaxNode<I>, void, undefined> {
    for (const descendant of this.descendants()) if (descendant.kind === kind) yield descendant
  }

  /** A cursor at this node, which cannot move above it. */
  walk(): TreeCursor<I> {
    return new TreeCursor(this)
  }

  /**
   * The node as an S-expression of its named descendants, with field
   * names, as Tree-sitter prints it: `(pair key: (name) value: (number))`.
   */
  toString(): string {
    let out = ""
    const visit = (green: Green, field: string | undefined) => {
      if (green.named || green === this.green) {
        if (String.isNonEmpty(out)) out += " "
        if (field !== undefined) out += `${field}: `
        out += `(${green.kind}`
        for (let index = 0; index < green.children.length; index++)
          visit(arrayAt(green.children, index), green.fields?.[index])
        out += ")"
      } else {
        for (let index = 0; index < green.children.length; index++)
          visit(arrayAt(green.children, index), green.fields?.[index])
      }
    }
    visit(this.green, this.fieldName)
    return out
  }

  toJSON(): SyntaxNodeJson {
    return { kind: this.kind, start: this.start, end: this.end }
  }

  /**
   * The child at `index`, without building its siblings.
   *
   * @internal
   */
  childView(index: number): SyntaxNode<I> {
    return this.childList?.[index] ?? this.makeChild(index)
  }

  private makeChild(index: number): SyntaxNode<I> {
    const green = this.green
    return new SyntaxNode(
      this.tree,
      arrayAt(green.children, index),
      this.start + numberAt(green.offsets, index),
      this,
      index
    )
  }
}

/** The smallest node, `root` or a descendant, that contains `[start, end)` (see `SyntaxNode.descendantAt`). */
const descendantOf = <I extends Input>(root: SyntaxNode<I>, start: number, end: number): SyntaxNode<I> => {
  let node = root
  while (true) {
    const index = node.childIndexAt(start)
    if (index < 0) return node
    const child = arrayAt(node.children, index)
    if (end > child.end) return node
    node = child
  }
}

/**
 * A cursor for walking a tree, as Tree-sitter's `TreeCursor`. It starts at
 * a node and cannot move above it.
 *
 * @since 0.2.0
 * @category models
 */
export class TreeCursor<I extends Input = string> {
  private current: SyntaxNode<I>
  private depth = 0

  /** @internal */
  constructor(node: SyntaxNode<I>) {
    this.current = node
  }

  /** The node at the cursor. */
  get node(): SyntaxNode<I> {
    return this.current
  }

  /** The field name of the node at the cursor, if any. */
  get field(): Option.Option<string> {
    return this.depth === 0 ? Option.none() : this.current.field
  }

  /** Moves to the first child; `false` if there is none. */
  gotoFirstChild(): boolean {
    return this.goto(this.current.childOrUndefined(0))
  }

  /** Moves to the last child; `false` if there is none. */
  gotoLastChild(): boolean {
    return this.goto(this.current.childOrUndefined(-1))
  }

  /** Moves to the child containing the input unit at `offset`; `false` if there is none. */
  gotoFirstChildForOffset(offset: number): boolean {
    return this.goto(this.current.childAtOrUndefined(offset))
  }

  /** Moves to the next sibling; `false` if there is none. */
  gotoNextSibling(): boolean {
    if (this.depth === 0) return false
    const next = this.current.nextSiblingNode
    if (next === undefined) return false
    this.current = next
    return true
  }

  /** Moves to the previous sibling; `false` if there is none. */
  gotoPreviousSibling(): boolean {
    if (this.depth === 0) return false
    const previous = this.current.previousSiblingNode
    if (previous === undefined) return false
    this.current = previous
    return true
  }

  /** Moves to the parent; `false` at the node the cursor started at. */
  gotoParent(): boolean {
    const parent = this.current.parentNode
    if (this.depth === 0 || parent === undefined) return false
    this.current = parent
    this.depth--
    return true
  }

  /** Moves to the deepest node containing the input unit at `offset`. */
  gotoDescendantAt(offset: number): void {
    while (this.gotoFirstChildForOffset(offset)) {
      // descend
    }
  }

  /** Starts again at `node`. */
  reset(node: SyntaxNode<I>): void {
    this.current = node
    this.depth = 0
  }

  private goto(node: SyntaxNode<I> | undefined): boolean {
    if (node === undefined) return false
    this.current = node
    this.depth++
    return true
  }
}

// -----------------------------------------------------------------------------
// Parsing
// -----------------------------------------------------------------------------

const expectedEof = ["end of input"]

const run = <A, E, I extends Input>(config: Config, input: I, previous: Previous | undefined): Tree<A, E, I> => {
  const state = new State<I>(input, { context: config.context ?? Context.empty() })
  const builder = new SyntaxBuilder(state, previous)
  const innerValue = Stack.run(config.inner.step, state, config.inner)
  // Text parsers record the encoding when they fail, which they may have done inside reused nodes
  if (state.encoding === undefined && previous !== undefined) state.encoding = previous.encoding
  let fatal: ErrorInfo | undefined
  let value: Option.Option<A> = Option.none()
  if (innerValue === Fail) {
    fatal = { failure: state.reportedFailure(), mode: state.mode }
  } else if (state.pos < state.end) {
    state.backtrack("Eof", expectedEof)
    fatal = { failure: state.reportedFailure(), mode: "Backtrack" }
  } else {
    // SAFETY: `config.inner` is the `Parser<A, ...>` given to `parse` or the parser its root `node` wraps, which returns
    // the same `A` (a `reparse` reuses the tree's config)
    value = Option.some(innerValue as A)
  }
  const green = builder.finish(config.kind, Option.getOrUndefined(value), fatal, state.pos)
  return new Tree<A, E, I>(input, value, builder.reused, green, config, state.encoding)
}

/**
 * The overloads of {@link parse}.
 *
 * @since 0.5.0
 * @category parsing
 */
export interface ParseFn {
  <A, E, I extends Input>(
    grammar: Parser<A, E, never, I>,
    input: NoInfer<Source<I>>,
    options?: ParseOptions
  ): Tree<A, E, I>
  <A, E, R, I extends Input>(
    grammar: Parser<A, E, R, I>,
    input: NoInfer<Source<I>>,
    options: ParseOptionsWithContext<R>
  ): Tree<A, E, I>
}

/**
 * Parses an input into a syntax {@link Tree}. The grammar's output is the
 * tree's `value`, and its {@link node}s are the tree's nodes. When the
 * grammar is itself a {@link node}, that node is the root; otherwise the
 * root is a node of kind `options.kind` (by default `"document"`).
 *
 * The parse never fails: recovered failures (see `Parser.resumeAfter`), a
 * fatal failure and unparsed input at the end all become `ERROR` nodes, and
 * are listed in `tree.errors`. The parse is interpreted, never compiled.
 *
 * @since 0.2.0
 * @category parsing
 */
export const parse: ParseFn = <A, E, R, I extends Input>(
  grammar: Parser<A, E, R, I>,
  input: I | Source<I>,
  options?: ParseOptions & { readonly context?: Context.Context<R> }
): Tree<A, E, I> => {
  const nodeOfResult = nodeOf(grammar)
  const isRoot = Predicate.isTagged(nodeOfResult, "Syntax") && nodeOfResult.kind !== undefined && nodeOfResult.named
  const config: Config = {
    kind: isRoot ? nodeOfResult.kind : (options?.kind ?? "document"),
    // SAFETY: a `Syntax` node's `self` is the parser that `node` wrapped, a parser built by this library
    inner: isRoot ? (nodeOfResult.self as Parser.Any) : grammar,
    lookahead: options?.lookahead ?? 0,
    context: options?.context
  }
  return run(config, fromSource<I>(input), undefined)
}

/**
 * Parses the new version of a tree's input, reusing the nodes of the tree
 * that the edits leave unchanged (Tree-sitter's `ts_tree_edit` followed by
 * `ts_parser_parse` with the old tree). The result is the tree a fresh
 * {@link parse} of `input` would build, but only the parts of the tree
 * around the edits are parsed again. `tree.reused` says how many nodes were
 * reused.
 *
 * `edits` describe how the old input became the new one, applied in order,
 * each in the coordinates of the input as the previous edits left it. When
 * they are omitted, the edit is found by comparing the inputs (their common
 * prefix and suffix), which takes time linear in their length but much less
 * than parsing.
 *
 * Errors in the new tree are those a fresh parse reports, except that an
 * error just after a reused node may list fewer expected alternatives.
 *
 * @example
 * ```ts
 * import { Ascii, Syntax } from "@thomasfosterau/effect-parse"
 *
 * const number = Syntax.node(Ascii.decInt, "number")
 * const tree = Syntax.parse(number, "12")
 * Syntax.reparse(tree, "123", [{ start: 2, oldEnd: 2, newEnd: 3 }]).root.value // 123
 * ```
 *
 * @since 0.2.0
 * @category parsing
 */
export const reparse = <A, E, I extends Input>(
  tree: Tree<A, E, I>,
  input: NoInfer<Source<I>>,
  edits?: Edit | ReadonlyArray<Edit>
): Tree<A, E, I> => {
  const next = fromSource<I>(input)
  const list = edits === undefined ? diffList(tree.input, next) : "start" in edits ? [edits] : edits
  const previous: Previous = {
    root: tree.green,
    oldLength: tree.input.length,
    newLength: next.length,
    segments: segmentsOf(tree.input.length, next.length, list),
    input: tree.input,
    extra: tree.config.lookahead,
    encoding: tree.encoding
  }
  return run(tree.config, next, previous)
}

/**
 * Replaces `[start, end)` of a tree's string input with `text` and parses
 * the result incrementally (see {@link reparse}).
 *
 * @since 0.2.0
 * @category parsing
 */
export const replace = <A, E>(
  tree: Tree<A, E, string>,
  start: number,
  end: number,
  text: string
): Tree<A, E, string> => {
  const input = tree.input
  checkCount(start, "start")
  checkCount(end, "end")
  if (end < start || end > input.length) {
    throw new RangeError(`invalid range [${start}, ${end}) of an input of length ${input.length}`)
  }
  return reparse(tree, input.slice(0, start) + text + input.slice(end), {
    start,
    oldEnd: end,
    newEnd: start + text.length
  })
}

/**
 * Finds the edit that turns `before` into `after`: the part between their
 * longest common prefix and suffix. `None` when they are equal.
 *
 * @since 0.2.0
 * @category parsing
 */
export const diff = <I extends Input>(before: I, after: I): Option.Option<Edit> =>
  Option.fromUndefinedOr(diffEdit(before, after))

const diffEdit = (before: Input, after: Input): Edit | undefined => {
  const currentBefore: Input = before
  const currentAfter: Input = after
  // SAFETY: the string reader is chosen only when `a` is a string, and `b` has the same type `I`
  const at = Predicate.isString(currentBefore)
    ? (input: Input, index: number) => (input as string).charCodeAt(index)
    : (input: Input, index: number) => input[index]
  const max = Math.min(currentBefore.length, currentAfter.length)
  let prefix = 0
  while (prefix < max && at(currentBefore, prefix) === at(currentAfter, prefix)) prefix++
  if (prefix === currentBefore.length && prefix === currentAfter.length) return undefined
  let suffix = 0
  while (
    suffix < max - prefix &&
    at(currentBefore, currentBefore.length - 1 - suffix) === at(currentAfter, currentAfter.length - 1 - suffix)
  )
    suffix++
  return { start: prefix, oldEnd: currentBefore.length - suffix, newEnd: currentAfter.length - suffix }
}

const diffList = (before: Input, after: Input): ReadonlyArray<Edit> => {
  const edit = diffEdit(before, after)
  return edit === undefined ? [] : [edit]
}

/** The stretches of the new input copied unchanged from the old one. */
const segmentsOf = (oldLength: number, newLength: number, edits: ReadonlyArray<Edit>): Array<Segment> => {
  let segments: Array<Segment> = oldLength > 0 ? [{ newStart: 0, oldStart: 0, length: oldLength }] : []
  let length = oldLength
  for (const { newEnd, oldEnd, start } of edits) {
    checkCount(start, "edit: start")
    checkCount(oldEnd, "edit: oldEnd")
    checkCount(newEnd, "edit: newEnd")
    if (!(oldEnd >= start && oldEnd <= length && newEnd >= start)) {
      throw new RangeError(
        `invalid edit { start: ${start}, oldEnd: ${oldEnd}, newEnd: ${newEnd} } of an input of length ${length}`
      )
    }
    const delta = newEnd - oldEnd
    const out: Array<Segment> = []
    for (const segment of segments) {
      const end = segment.newStart + segment.length
      if (segment.newStart < start) {
        out.push({
          newStart: segment.newStart,
          oldStart: segment.oldStart,
          length: Math.min(end, start) - segment.newStart
        })
      }
      if (end > oldEnd) {
        const from = Math.max(segment.newStart, oldEnd)
        out.push({ newStart: from + delta, oldStart: segment.oldStart + (from - segment.newStart), length: end - from })
      }
    }
    segments = out
    length += delta
  }
  if (length !== newLength) {
    throw new RangeError(`the edits give an input of length ${length}, but the new input has length ${newLength}`)
  }
  return segments
}

/**
 * The errors of a tree as LSP diagnostics, for a language server to publish
 * after each {@link parse} or {@link reparse}: `ParseError.toLspDiagnostic`
 * of each of `tree.errors`, reading the input once for all of them.
 *
 * @example
 * ```ts
 * import { Ascii, Parser, Syntax, Token } from "@thomasfosterau/effect-parse"
 *
 * const number = Syntax.node(Ascii.decInt, "number").pipe(Parser.resumeAfter(Token.takeTill(",")))
 * const tree = Syntax.parse(Parser.separated(number, Token.literal(",")), "1,x,y")
 * Syntax.lspDiagnostics(tree, { source: "numbers" }).map((d) => d.range.start)
 * // [{ line: 0, character: 2 }, { line: 0, character: 4 }]
 * ```
 *
 * @since 0.9.0
 * @category errors
 */
export const lspDiagnostics = <I extends Input>(
  tree: Tree<unknown, unknown, I>,
  options?: ParseError.LspOptions
): ReadonlyArray<ParseError.LspDiagnostic> => ParseError.toLspDiagnostics(tree.errors, options)

// -----------------------------------------------------------------------------
// Queries
// -----------------------------------------------------------------------------

/**
 * What is wrong with a query, and where in its source.
 *
 * @since 0.9.0
 * @category errors
 */
export class QueryError
  extends /*#__PURE__*/ Schema.TaggedError<QueryError, { readonly QueryError: unique symbol }>()("QueryError", {
    /** The offset of the error in the query. */
    offset: Schema.Int,
    /** The 1-based line and column of the error. */
    position: ParseError.LineColumn,
    /** Shows the error in the query, as a `ParseError`'s message does. */
    message: Schema.String
  }) {}

type NameChar =
  | ("a" | "b" | "c" | "d" | "e" | "f" | "g" | "h" | "i" | "j" | "k" | "l" | "m")
  | ("n" | "o" | "p" | "q" | "r" | "s" | "t" | "u" | "v" | "w" | "x" | "y" | "z")
  | ("0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "_" | "." | "-")

/** The name at the start of `S`. */
type NameOf<S extends string, Name extends string = ""> = S extends `${infer C}${infer Rest}`
  ? Lowercase<C> extends NameChar
    ? NameOf<Rest, `${Name}${C}`>
    : Name
  : Name

/** The names after each `@` of `S`, which has no strings or comments. */
type NamesIn<S extends string, Names extends string = never> = S extends `${string}@${infer Rest}`
  ? NamesIn<Rest, Names | NameOf<Rest>>
  : Names

/** Whether `S` ends with a backslash that is not itself escaped. */
type EndsEscaped<S extends string> = S extends `${infer Rest}\\\\`
  ? EndsEscaped<Rest>
  : S extends `${string}\\`
    ? true
    : false

/** `S` from after the end of the string it starts inside. */
type AfterString<S extends string> = S extends `${infer Text}"${infer Rest}`
  ? EndsEscaped<Text> extends true
    ? AfterString<Rest>
    : Rest
  : ""

type AfterLine<S extends string> = S extends `${string}\n${infer Rest}` ? Rest : ""

type NamesOf<S extends string, Names extends string = never> = S extends `${infer Before}"${infer Rest}`
  ? Before extends `${infer Code};${string}`
    ? S extends `${Code};${infer Comment}`
      ? NamesOf<AfterLine<Comment>, Names | NamesIn<Code>>
      : never
    : NamesOf<AfterString<Rest>, Names | NamesIn<Before>>
  : S extends `${infer Code};${infer Comment}`
    ? NamesOf<AfterLine<Comment>, Names | NamesIn<Code>>
    : Names | NamesIn<S>

/**
 * The capture names of a query, from its source: a union of string literals
 * when the source is a literal, else `string`.
 *
 * @since 0.9.0
 * @category models
 */
export type CaptureNames<Source extends string> = string extends Source ? string : NamesOf<Source>

/**
 * A query over syntax trees, made by {@link query}. It can be run any
 * number of times, on trees of any grammar.
 *
 * @since 0.9.0
 * @category models
 */
export class Query<out Name extends string = string> {
  /** @internal */
  constructor(
    /** The query as it was written. */
    readonly source: string,
    /** The names of its captures, in the order they first appear. */
    readonly captureNames: ReadonlyArray<Name>,
    /** @internal */
    readonly compiled: Q.Compiled
  ) {}
}

/**
 * A node captured by a query, and the name it was captured under.
 *
 * @since 0.9.0
 * @category models
 */
export interface QueryCapture<out Name extends string = string, I extends Input = string> {
  readonly name: Name
  readonly node: SyntaxNode<I>
}

/**
 * A match of one of a query's patterns.
 *
 * @since 0.9.0
 * @category models
 */
export interface QueryMatch<out Name extends string = string, I extends Input = string> {
  /** The index of the pattern among the query's top-level patterns. */
  readonly pattern: number
  /** The captured nodes, in document order. A name under a `*` or `+` can appear several times, or not at all. */
  readonly captures: ReadonlyArray<QueryCapture<Name, I>>
}

/**
 * Options for {@link matches} and {@link captures}.
 *
 * @since 0.9.0
 * @category models
 */
export interface QueryOptions {
  /**
   * Only finds the matches whose outermost node overlaps the input
   * `[start, end)`, without visiting nodes outside it. The captured nodes may
   * lie outside. An empty range overlaps the nodes it touches.
   */
  readonly range?: readonly [start: number, end: number]
  /**
   * How predicates read the text of a byte input. Defaults to the encoding
   * the tree's errors are shown in, else UTF-8.
   */
  readonly encoding?: Encoding<Uint8Array>
}

/**
 * Compiles a query: patterns for nodes, in a subset of Tree-sitter's
 * [query language](https://tree-sitter.github.io/tree-sitter/using-parsers/queries/index.html).
 *
 * - `(pair)` matches a named node of that kind, `"="` an anonymous one,
 *   `(_)` any named node, `_` any node, and `(ERROR)` input that did not parse.
 * - `(pair key: (name) (number))` matches a `pair` with those children, in
 *   that order; other children may come before, between and after them.
 *   `key:` requires the child's field.
 * - `[(name) (number)]` matches what the first alternative that fits does.
 * - `?`, `*` and `+` after a child pattern make it optional or repeated. It
 *   takes as many of the children as it can before the one that the next
 *   unquantified pattern matches, each in the first way it matches.
 * - `@name` after a pattern captures its node.
 * - `(#eq? @a "text")`, `(#eq? @a @b)`, `(#match? @a "regular expression")`,
 *   `#not-eq?`, `#not-match?` and `(#any-of? @a "one" "two")` keep the matches
 *   whose captured text passes, and go inside a pattern's parentheses or beside
 *   it in a group: `((name) @n (#eq? @n "x"))`. When a name captured several
 *   nodes, all must pass; when none, the predicate holds.
 * - `;` starts a comment.
 *
 * There is one match for each way the patterns without a quantifier can be
 * matched that captures different nodes. Anchors (`.`), negated fields
 * (`!field`), sequences of siblings in a group, quantifiers outside a node and
 * directives (`#set!`) are not supported, and are errors.
 *
 * @example
 * ```ts
 * import { Ascii, Parser, Syntax, Token } from "@thomasfosterau/effect-parse"
 * import * as Result from "effect/Result"
 *
 * const name = Syntax.node(Ascii.alpha1, "name")
 * const number = Syntax.node(Ascii.decInt, "number")
 * const pair = Syntax.node(Parser.separatedPair(name, Token.literal("="), number), "pair")
 * const tree = Syntax.parse(Parser.separated(pair, Token.literal(",")), "x=1,y=2")
 *
 * const query = Result.getOrThrow(Syntax.query(`(pair (name) @key (number) @value (#eq? @key "y"))`))
 * Array.from(Syntax.matches(query, tree), (m) => m.captures.map((c) => [c.name, c.node.text]))
 * // [[["key", "y"], ["value", "2"]]]
 * ```
 *
 * @since 0.9.0
 * @category queries
 */
export const query = <Source extends string>(source: Source): Result.Result<Query<CaptureNames<Source>>, QueryError> =>
  Q.compile(source).pipe(
    Result.map(
      (compiled) =>
        // SAFETY: `CaptureNames` finds the names after each `@` outside strings and comments, which are those parsed
        new Query(source, compiled.names as ReadonlyArray<CaptureNames<Source>>, compiled)
    ),
    Result.mapError(({ message, offset, position }) => new QueryError({ offset, position, message }))
  )

/**
 * Finds the matches of a query in a tree, lazily: in document order of the
 * outermost node matched, then in the order of the query's patterns.
 *
 * After an edit, pass the range of the new text to look only at the nodes
 * around it. Throws a `RangeError` if the range is not two offsets in order.
 *
 * @example
 * ```ts
 * import { Ascii, Parser, Syntax, Token } from "@thomasfosterau/effect-parse"
 * import * as Result from "effect/Result"
 *
 * const number = Syntax.node(Ascii.decInt, "number")
 * const tree = Syntax.parse(Parser.separated(number, Token.literal(",")), "1,2,3")
 * const query = Result.getOrThrow(Syntax.query("(number) @n"))
 *
 * const edited = Syntax.replace(tree, 2, 3, "20") // "1,20,3"
 * Array.from(Syntax.matches(query, edited, { range: [2, 4] })).length // 1
 * ```
 *
 * @since 0.9.0
 * @category queries
 */
export const matches = <Name extends string, I extends Input>(
  query: Query<Name>,
  tree: Tree<unknown, unknown, I>,
  options?: QueryOptions
): Generator<QueryMatch<Name, I>, void, undefined> => {
  const [start, end] = options?.range ?? [0, tree.input.length]
  checkCount(start, "range: start")
  checkCount(end, "range: end")
  if (end < start) throw new RangeError(`invalid range [${start}, ${end})`)
  const encoding = options?.encoding ?? tree.encoding ?? utf8
  // SAFETY: a query's captures have the names in its source, which are `Name`
  return Q.run(query.compiled, tree.root, start, end, encoding) as Generator<QueryMatch<Name, I>, void, undefined>
}

/**
 * The captures of every match of a query (see {@link matches}), in document
 * order: by where the nodes start, a node before those inside it. A node
 * captured by several matches appears once for each.
 *
 * @example
 * ```ts
 * import { Ascii, Parser, Syntax, Token } from "@thomasfosterau/effect-parse"
 * import * as Result from "effect/Result"
 *
 * const word = Syntax.node(Ascii.alpha1, "word")
 * const number = Syntax.node(Ascii.decInt, "number")
 * const tree = Syntax.parse(Parser.separated(Parser.alt(word, number), Token.literal(" ")), "a 1 b")
 *
 * const query = Result.getOrThrow(Syntax.query("(number) @constant (word) @variable"))
 * Syntax.captures(query, tree).map((c) => c.name) // ["variable", "constant", "variable"]
 * ```
 *
 * @since 0.9.0
 * @category queries
 */
export const captures = <Name extends string, I extends Input>(
  query: Query<Name>,
  tree: Tree<unknown, unknown, I>,
  options?: QueryOptions
): ReadonlyArray<QueryCapture<Name, I>> =>
  Array.sort(
    globalThis.Array.from(matches(query, tree, options)).flatMap((match) => match.captures),
    documentOrder
  )

const depthOf = (node: SyntaxNode<any>): number => {
  let depth = 0
  for (let parent = node.parentNode; parent !== undefined; parent = parent.parentNode) depth++
  return depth
}

/** By where the node starts, a node before those inside it: only nodes with one span need their depths compared. */
const documentOrder: Order.Order<QueryCapture<string, any>> = ({ node: firstNode }, { node: secondNode }) =>
  Order.Number(firstNode.start, secondNode.start) ||
  Order.Number(secondNode.end, firstNode.end) ||
  Order.Number(depthOf(firstNode), depthOf(secondNode))

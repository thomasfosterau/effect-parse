/**
 * The block phase: the document's lines to its block nodes, by the
 * algorithm of CommonMark's appendix. Each line is matched against the open
 * containers (block quotes, list items, footnote definitions), then opens
 * new ones or adds to the open leaf. A leaf's text is kept with the list its
 * inline nodes go in, for the inline phase, which needs every definition of
 * the document.
 *
 * Containers are a stack, not recursion, and a line costs its own length
 * however many are open.
 */
import * as Arr from "effect/Array"
import * as Option from "effect/Option"
import { Fail } from "../../Input.js"
import type { State } from "../../Input.js"
import type { Block, Definition, Heading, Inline, List, ListItem, TableCell, TableRow } from "../../Markdown.js"
import type * as Parser from "../../Parser.js"
import { at, numberAt } from "../array.js"
import * as C from "./characters.js"
import * as Grammar from "./grammar.js"
import type { Settings } from "./settings.js"
import type { Source } from "./source.js"
import { offsetIn, sliceSource } from "./source.js"

/** A leaf block's text, waiting for the inline phase to fill `out`. */
export interface Pending {
  readonly source: Source
  readonly out: Array<Inline>
  /** The depth of the nodes in `out`. */
  readonly depth: number
}

/** What the block phase makes of a document. */
export interface Document {
  readonly children: ReadonlyArray<Block>
  readonly pending: ReadonlyArray<Pending>
  readonly links: ReadonlyMap<string, Grammar.Target>
  readonly footnotes: ReadonlySet<string>
}

/** Where a block that may still grow ends so far: an offset, and the number of that line. */
interface Extent {
  end: number
  endLine: number
}

/** A list whose next item may still come. */
interface OpenList extends Extent {
  readonly start: number
  readonly marker: Grammar.ListMarker
  readonly items: Array<ListItem>
  /** Whether a blank line separates two of its items. */
  spread: boolean
}

interface Container extends Extent {
  readonly kind: "root" | "quote" | "item" | "footnote"
  readonly start: number
  /** The depth of its children. */
  readonly depth: number
  /** For an item, how far its content is indented. */
  readonly indent: number
  /** For a footnote, its label. */
  readonly label: string
  readonly children: Array<Block>
  list: OpenList | undefined
  /** Whether a blank line separates two of its children. */
  spread: boolean
  /** For a task list item, whether it is done. */
  checked: Option.Option<boolean>
}

interface Paragraph {
  readonly kind: "paragraph"
  readonly startLine: number
  /** Where each line's text starts and ends. */
  readonly starts: Array<number>
  readonly ends: Array<number>
}

/** A code, HTML or maths block, whose lines are kept as they are. */
interface Verbatim extends Extent {
  readonly kind: "fenced" | "indented" | "html" | "math"
  readonly start: number
  readonly startLine: number
  readonly lines: Array<string>
  /** For a fenced block, its fence; for one or for maths, how far the first line is indented. */
  readonly char: number
  readonly length: number
  readonly indent: number
  readonly info: string
  /** For HTML, what the last line contains; `undefined` when a blank line ends it. */
  readonly close: RegExp | undefined
}

interface OpenTable extends Extent {
  readonly kind: "table"
  readonly start: number
  readonly startLine: number
  readonly align: ReadonlyArray<Option.Option<"left" | "center" | "right">>
  readonly rows: Array<TableRow>
}

type Leaf = Paragraph | Verbatim | OpenTable

/** Where the block phase stopped, at a block nested deeper than the limit. */
export interface TooDeep {
  readonly tooDeepAt: number
}

export const parse = (input: string, start: number, settings: Settings): Document | TooDeep =>
  new Blocks(input, start, settings).parse()

class Blocks {
  private readonly input: string
  private readonly settings: Settings
  private readonly state: State<string>
  private readonly containers: Array<Container>
  /** The indices in `containers` of the block quotes. */
  private readonly quotes: Array<number> = []
  private leaf: Leaf | undefined = undefined
  private readonly pending: Array<Pending> = []
  private readonly links = new Map<string, Grammar.Target>()
  private readonly footnotes = new Set<string>()
  private tooDeepAt: number | undefined = undefined

  // The cursor within a line. A tab is as many columns as reach the next
  // multiple of four, and a container may take only some of them.
  private line = 0
  private lineEnd = 0
  private pos: number
  private column = 0
  /** The columns left of a tab at `pos` that a container took part of; 0 if none. */
  private tabRest = 0
  /** The next character that isn't a space or tab, and how many columns away it is. */
  private text = 0
  private indent = 0

  /**
   * The last line of `breakChar`s found not to be a break, for the character
   * before here: `- - - a` asks again at each item.
   */
  private breakStop = 0
  private breakChar = 0

  constructor(input: string, start: number, settings: Settings) {
    this.input = input
    this.settings = settings
    this.state = Grammar.stateOf(input)
    this.pos = start
    this.containers = [this.container("root", start, 1)]
  }

  parse(): Document | TooDeep {
    const { input } = this
    let { pos } = this
    const newline = /\r\n?|\n/g
    while (pos < input.length) {
      newline.lastIndex = pos
      const match = newline.exec(input)
      this.lineEnd = match === null ? input.length : match.index
      this.pos = pos
      this.column = 0
      this.tabRest = 0
      this.readLine()
      if (this.tooDeepAt !== undefined) return { tooDeepAt: this.tooDeepAt }
      pos = match === null ? input.length : newline.lastIndex
      this.line++
    }
    this.closeTo(1)
    const root = at(this.containers, 0)
    this.closeList(root)
    // Definitions and paragraphs are the last to be made, at the end of their block
    if (this.tooDeepAt !== undefined) return { tooDeepAt: this.tooDeepAt }
    return { children: root.children, pending: this.pending, links: this.links, footnotes: this.footnotes }
  }

  // ---- the cursor -----------------------------------------------------------------

  /** Finds the next character that isn't a space or tab. */
  private findText(): void {
    const { input, lineEnd } = this
    let pos = this.pos
    let column = this.column
    if (this.tabRest > 0) {
      column += this.tabRest
      pos++
    }
    for (; pos < lineEnd; pos++) {
      const c = input.charCodeAt(pos)
      if (c === C.Space) column++
      else if (c === C.Tab) column += 4 - (column % 4)
      else break
    }
    this.text = pos
    this.indent = column - this.column
  }

  private get isBlank(): boolean {
    return this.text >= this.lineEnd
  }

  /** Moves past up to `columns` columns of white space, which may end within a tab. */
  private skipColumns(columns: number): void {
    let rest = columns
    while (rest > 0 && this.pos < this.lineEnd) {
      const c = this.input.charCodeAt(this.pos)
      if (c !== C.Tab) {
        if (c !== C.Space) return
        this.pos++
        this.column++
        rest--
        continue
      }
      const width = this.tabRest > 0 ? this.tabRest : 4 - (this.column % 4)
      const taken = Math.min(width, rest)
      this.column += taken
      this.tabRest = width - taken
      if (this.tabRest === 0) this.pos++
      rest -= taken
    }
  }

  /** Moves to `offset`, past characters that are one column each. */
  private moveTo(offset: number): void {
    this.column += offset - this.pos
    this.pos = offset
    this.tabRest = 0
  }

  private moveToText(): void {
    this.column += this.indent
    this.pos = this.text
    this.tabRest = 0
  }

  /** The rest of the line, with what is left of a tab as spaces. */
  private restOfLine(): string {
    if (this.tabRest === 0) return this.input.slice(this.pos, this.lineEnd)
    return " ".repeat(this.tabRest) + this.input.slice(this.pos + 1, this.lineEnd)
  }

  private run<A>(parser: Parser.Parser<A>): A | Fail {
    return Grammar.runAt(parser, this.state, this.text)
  }

  /** The end of the line, less the spaces and tabs before it. */
  private trimEnd(from: number, end: number): number {
    let pos = end
    while (pos > from && C.isBlank(this.input.charCodeAt(pos - 1))) pos--
    return pos
  }

  // ---- lines ------------------------------------------------------------------------

  private readLine(): void {
    const matched = this.matchContainers()
    const isWhole = matched === this.containers.length
    if (isWhole && this.leaf !== undefined && this.leaf.kind !== "paragraph" && this.continueLeaf(this.leaf)) return
    // Whether the line may go on with a paragraph that its containers don't reach
    const isLazy = !isWhole && this.leaf?.kind === "paragraph"
    if (!isWhole && !isLazy) this.closeTo(matched)
    if (this.openBlocks(matched, isLazy)) return
    const { leaf } = this
    if (this.isBlank) {
      if (leaf?.kind === "paragraph") this.closeTo(isLazy ? matched : this.containers.length)
    } else if (leaf?.kind === "paragraph") {
      leaf.starts.push(this.text)
      leaf.ends.push(this.lineEnd)
    } else {
      this.leaf = { kind: "paragraph", startLine: this.line, starts: [this.text], ends: [this.lineEnd] }
    }
  }

  /** Moves past the markers and indentation of the open containers; returns how many go on. */
  private matchContainers(): number {
    const { containers, quotes } = this
    let quote = 0
    let i = 1
    for (; i < containers.length; i++) {
      this.findText()
      const container = at(containers, i)
      if (container.kind === "quote") {
        if (this.isBlank || this.indent > 3 || this.input.charCodeAt(this.text) !== C.Greater) break
        this.skipQuoteMarker(container)
        quote++
      } else if (this.isBlank && i === containers.length - 1 && this.isEmpty(container)) break
      else if (this.indent >= container.indent) this.skipColumns(container.indent)
      else if (this.isBlank) i = this.skipAtBlank(quotes[quote] ?? containers.length)
      else break
    }
    this.findText()
    return i
  }

  /** Goes on with every container up to the quote at `next`, as a blank line does; returns the last. */
  private skipAtBlank(next: number): number {
    this.moveToText()
    const last = next - 1
    return next === this.containers.length && this.isEmpty(at(this.containers, last)) ? last - 1 : last
  }

  private isEmpty(container: Container): boolean {
    return this.leaf === undefined && container.list === undefined && Arr.isReadonlyArrayEmpty(container.children)
  }

  private skipQuoteMarker(quote: Extent): void {
    this.moveToText()
    this.moveTo(this.pos + 1)
    quote.end = this.pos
    quote.endLine = this.line
    this.skipColumns(1)
  }

  /** Adds the line to a leaf other than a paragraph, unless it has ended. */
  private continueLeaf(leaf: Verbatim | OpenTable): boolean {
    switch (leaf.kind) {
      case "table":
        // Another block may start here instead, so `openBlocks` adds rows
        if (this.isBlank) this.closeLeaf()
        return false
      case "fenced":
        if (this.isClosingFence(leaf)) {
          leaf.end = this.trimEnd(this.pos, this.lineEnd)
          leaf.endLine = this.line
          this.closeLeaf()
          return true
        }
        this.skipColumns(Math.min(this.indent, leaf.indent))
        this.addLine(leaf)
        return true
      case "math":
        this.addMathLine(leaf)
        return true
      case "indented":
        if (this.indent < 4 && !this.isBlank) break
        this.skipColumns(4)
        this.addLine(leaf)
        return true
      case "html":
        if (this.isBlank && leaf.close === undefined) break
        this.addHtmlLine(leaf)
        return true
    }
    this.closeLeaf()
    return false
  }

  private isClosingFence(leaf: Verbatim): boolean {
    if (this.indent > 3) return false
    let pos = this.text
    while (pos < this.lineEnd && this.input.charCodeAt(pos) === leaf.char) pos++
    return pos - this.text >= leaf.length && this.trimEnd(pos, this.lineEnd) === pos
  }

  private addLine(leaf: Verbatim): void {
    leaf.lines.push(this.restOfLine())
    leaf.end = this.lineEnd
    leaf.endLine = this.line
  }

  private addHtmlLine(leaf: Verbatim): void {
    this.addLine(leaf)
    if (leaf.close?.test(this.input.slice(this.pos, this.lineEnd)) === true) this.closeLeaf()
  }

  private addMathLine(leaf: Verbatim): void {
    const close = this.trimEnd(this.text, this.lineEnd) - 2
    const isClosed =
      close >= this.text &&
      this.input.charCodeAt(close) === C.Dollar &&
      this.input.charCodeAt(close + 1) === C.Dollar &&
      !C.isEscaped(this.input, this.text, close)
    this.skipColumns(Math.min(this.indent, leaf.indent))
    this.addLine(leaf)
    if (isClosed) this.closeMath(leaf, close)
  }

  /** Ends a maths block at the `$$` at `close`, on the line just added. */
  private closeMath(leaf: Verbatim, close: number): void {
    const last = leaf.lines.length - 1
    leaf.lines[last] = at(leaf.lines, last).slice(0, close - this.lineEnd)
    leaf.end = close + 2
    this.closeLeaf()
  }

  // ---- the starts of blocks ----------------------------------------------------------

  /**
   * Opens the blocks that start on this line, whose containers up to
   * `matched` go on. Returns whether they took the whole line.
   */
  private openBlocks(matched: number, isLazy: boolean): boolean {
    let unmatched = isLazy ? matched : undefined
    /** Closes what the line doesn't continue, once a block is known to start. */
    const close = (): void => {
      if (unmatched === undefined) this.closeLeaf()
      else this.closeTo(unmatched)
      unmatched = undefined
    }
    while (!this.isBlank) {
      const isParagraph = this.leaf?.kind === "paragraph"
      if (this.indent > 3) {
        if (isParagraph) return false
        close()
        this.openIndented()
        return true
      }
      const c = this.input.charCodeAt(this.text)
      if (this.openLeaf(c, close, isParagraph, unmatched === undefined)) return true
      // `openLeaf` closes a paragraph that turns out to be definitions alone
      const continuesParagraph = this.leaf?.kind === "paragraph" && unmatched === undefined
      if (!this.openContainer(c, close, continuesParagraph)) return this.addToTable(c, continuesParagraph)
    }
    return false
  }

  /** Opens a container, if `c` starts one. */
  private openContainer(c: number, close: () => void, isParagraph: boolean): boolean {
    if (c === C.Greater) {
      close()
      this.openQuote()
      return true
    }
    if (C.isListMarker(c)) return this.openItem(close, isParagraph)
    return c === C.BracketOpen && this.settings.footnotes && this.openFootnote(close)
  }

  /** Adds the line to the open table, or makes one of the open paragraph if `c` starts a delimiter row. */
  private addToTable(c: number, isParagraph: boolean): boolean {
    if (this.leaf?.kind !== "table") {
      return isParagraph && this.settings.tables && C.isDelimiterRow(c) && this.openTable()
    }
    this.addRow(this.leaf)
    return true
  }

  /** Opens a block that isn't a container, if `c` starts one. */
  private openLeaf(c: number, close: () => void, isParagraph: boolean, isMatched: boolean): boolean {
    switch (c) {
      case C.Hash:
        return this.openHeading(close)
      case C.Backtick:
      case C.Tilde:
        return this.openFence(c, close)
      case C.Less:
        return this.settings.html && this.openHtml(close, isParagraph)
      case C.Dollar:
        return this.settings.math && this.openMath(close)
      case C.Equals:
        return isParagraph && isMatched && this.closeSetext(1)
      case C.Minus:
        return (isParagraph && isMatched && this.closeSetext(2)) || this.openBreak(c, close)
      case C.Star:
      case C.Underscore:
        return this.openBreak(c, close)
      default:
        return false
    }
  }

  private openBreak(c: number, close: () => void): boolean {
    if (this.text < this.breakStop && c === this.breakChar) return false
    let count = 0
    for (let pos = this.text; pos < this.lineEnd; pos++) {
      const next = this.input.charCodeAt(pos)
      if (next === c) count++
      else if (!C.isBlank(next)) {
        this.breakStop = pos
        this.breakChar = c
        return false
      }
    }
    if (count < 3) return false
    close()
    const span = { start: this.text, end: this.trimEnd(this.text, this.lineEnd) }
    this.addBlock({ type: "thematicBreak", span }, this.line, this.line)
    return true
  }

  private openHeading(close: () => void): boolean {
    const depth = this.run(Grammar.atxMarker)
    if (depth === Fail) return false
    close()
    const { input } = this
    const marker = this.text + depth
    const end = this.trimEnd(marker, this.lineEnd)
    // A closing run of `#`s counts only after a space
    let closing = end
    while (closing > marker && input.charCodeAt(closing - 1) === C.Hash) closing--
    const isClosed = closing === marker || C.isBlank(input.charCodeAt(closing - 1))
    let start = marker
    while (start < end && C.isBlank(input.charCodeAt(start))) start++
    const textEnd = Math.max(start, isClosed ? this.trimEnd(marker, closing) : end)
    this.addHeading(depth, this.text, end, { text: input.slice(start, textEnd), starts: [0], offsets: [start] })
    return true
  }

  private addHeading(depth: number, start: number, end: number, source: Source, startLine = this.line): void {
    const children: Array<Inline> = []
    // SAFETY: both kinds of heading have from one to six levels
    const level = depth as Heading["depth"]
    this.addBlock({ type: "heading", depth: level, children, span: { start, end } }, startLine, this.line)
    this.addPending(source, children, this.depth + 1)
  }

  /** Makes the open paragraph a heading, if this line underlines it. */
  private closeSetext(depth: 1 | 2): boolean {
    const { leaf } = this
    if (leaf?.kind !== "paragraph") return false
    const end = this.trimEnd(this.text, this.lineEnd)
    const c = this.input.charCodeAt(this.text)
    for (let pos = this.text; pos < end; pos++) if (this.input.charCodeAt(pos) !== c) return false
    const text = this.takeDefinitions(leaf)
    this.leaf = undefined
    // It was all definitions, so there is nothing to underline
    if (text === undefined) return false
    this.addHeading(depth, numberAt(text.source.offsets, 0), end, text.source, text.startLine)
    return true
  }

  private openFence(char: number, close: () => void): boolean {
    const length = this.run(Grammar.fence)
    if (length === Fail) return false
    close()
    const end = this.trimEnd(this.text, this.lineEnd)
    this.leaf = {
      ...this.verbatim("fenced"),
      char,
      length,
      indent: this.indent,
      info: this.input.slice(this.text + length, end).trim(),
      end
    }
    return true
  }

  /** Opens maths at a `$$`, unless the line goes on after the `$$` that closes it: that is text. */
  private openMath(close: () => void): boolean {
    const { input, lineEnd, text } = this
    const start = text + 2
    if (input.charCodeAt(text + 1) !== C.Dollar || input.charCodeAt(start) === C.Dollar) return false
    const end = C.findDollars(input, start, lineEnd)
    if (end >= 0 && this.trimEnd(end + 2, lineEnd) > end + 2) return false
    close()
    const leaf = { ...this.verbatim("math"), indent: this.indent }
    this.leaf = leaf
    leaf.lines.push(input.slice(start, lineEnd))
    if (end >= 0) this.closeMath(leaf, end)
    return true
  }

  private verbatim(kind: Verbatim["kind"]): Verbatim {
    const { line, lineEnd, text } = this
    const extent = { start: text, startLine: line, end: lineEnd, endLine: line }
    return { kind, ...extent, lines: [], char: 0, length: 0, indent: 0, info: "", close: undefined }
  }

  private openIndented(): void {
    this.skipColumns(4)
    const leaf = { ...this.verbatim("indented"), start: this.pos }
    this.leaf = leaf
    this.addLine(leaf)
  }

  private openHtml(close: () => void, isParagraph: boolean): boolean {
    const condition = this.htmlCondition(isParagraph)
    if (condition === undefined) return false
    close()
    const leaf = { ...this.verbatim("html"), close: condition === "blank" ? undefined : condition }
    this.leaf = leaf
    this.addHtmlLine(leaf)
    return true
  }

  /** What ends an HTML block that starts here; `undefined` if none does. */
  private htmlCondition(isParagraph: boolean): RegExp | "blank" | undefined {
    const tag = this.run(Grammar.blockTag)
    if (tag !== Fail) {
      const isRaw = Grammar.isRawTag(tag.name)
      if (isRaw && !tag.closing && this.input.charCodeAt(this.state.pos) !== C.Slash) return closeRaw
      if (Grammar.isBlockTag(tag.name)) return "blank"
      if (isRaw && !tag.closing) return undefined
    } else {
      const span = Grammar.htmlSpans.find(({ open }) => this.run(open) !== Fail)
      if (span !== undefined) return span.closeLine
    }
    // Any other tag, alone on its line, but not within a paragraph
    if (isParagraph || this.run(Grammar.htmlTag) === Fail || this.state.pos > this.lineEnd) return undefined
    return this.trimEnd(this.state.pos, this.lineEnd) === this.state.pos ? "blank" : undefined
  }

  // ---- containers ----------------------------------------------------------------------

  private get depth(): number {
    return at(this.containers, this.containers.length - 1).depth
  }

  private container(kind: Container["kind"], start: number, depth: number, indent = 0, label = ""): Container {
    const extent = { start, end: start, endLine: this.line }
    const contents = { children: [], list: undefined, spread: false, checked: Option.none() }
    return { kind, depth, indent, label, ...extent, ...contents }
  }

  private open(container: Container): void {
    this.checkDepth(container.depth - 1, container.start)
    this.containers.push(container)
  }

  private checkDepth(depth: number, offset: number): void {
    if (depth > this.settings.maxDepth) this.tooDeepAt ??= offset
  }

  private openQuote(): void {
    this.startBlock(this.line)
    const quote = this.container("quote", this.text, this.depth + 1)
    this.quotes.push(this.containers.length)
    this.open(quote)
    this.skipQuoteMarker(quote)
    this.findText()
  }

  private openFootnote(close: () => void): boolean {
    const label = this.run(Grammar.footnoteMarker)
    if (label === Fail) return false
    close()
    this.startBlock(this.line)
    this.open(this.container("footnote", this.text, this.depth + 1, 4, label))
    this.footnotes.add(Grammar.normalizeLabel(label))
    this.moveContainerText()
    // The text on the marker's line is not indented code, however far away it is
    this.findText()
    this.moveToText()
    this.findText()
    return true
  }

  /** Moves past a container's marker, which the parser just run matched. */
  private moveContainerText(): void {
    const end = this.state.pos
    this.moveToText()
    this.moveTo(end)
    const container = at(this.containers, this.containers.length - 1)
    container.end = end
  }

  private openItem(close: () => void, interrupts: boolean): boolean {
    const marker = this.run(Grammar.listMarker)
    if (marker === Fail) return false
    const markerEnd = this.state.pos
    if (interrupts) {
      const isEmpty = this.trimEnd(markerEnd, this.lineEnd) === markerEnd
      if (isEmpty || Option.exists(marker.start, (n) => n !== 1)) return false
    }
    close()
    const start = this.text
    const { indent } = this
    const parent = at(this.containers, this.containers.length - 1)
    let list = parent.list
    if (list === undefined || !isSameList(list.marker, marker)) {
      this.startBlock(this.line)
      const extent = { start, end: start, endLine: this.line }
      list = { marker, items: [], spread: false, ...extent }
      parent.list = list
    } else if (this.line > list.endLine + 1) list.spread = true
    const markerWidth = markerEnd - start
    this.moveToText()
    this.moveTo(markerEnd)
    this.findText()
    // One to four spaces belong to the marker; more start indented code after one
    const isOne = this.isBlank || this.indent > 4
    const padding = isOne ? 1 : this.indent
    const item = this.container("item", start, parent.depth + 2, indent + markerWidth + padding)
    item.end = markerEnd
    this.checkDepth(parent.depth, start)
    this.open(item)
    this.skipColumns(padding)
    this.findText()
    return true
  }

  /** Closes the containers from index `count` on, and the leaf in the innermost. */
  private closeTo(count: number): void {
    this.closeLeaf()
    while (this.containers.length > count) this.closeContainer()
  }

  private closeContainer(): void {
    const container = this.containers.pop()
    if (container === undefined) return
    this.closeList(container)
    const parent = at(this.containers, this.containers.length - 1)
    const { checked, children, end, endLine, label, spread, start } = container
    const span = { start, end }
    if (container.kind === "item") {
      const { list } = parent
      if (list === undefined) return
      list.items.push({ type: "listItem", spread, checked, children, span })
      list.end = end
      list.endLine = endLine
      return
    }
    if (container.kind === "quote") {
      this.quotes.pop()
      parent.children.push({ type: "blockquote", children, span })
    } else {
      parent.children.push({
        type: "footnoteDefinition",
        identifier: Grammar.identifierOf(label),
        label,
        children,
        span
      })
    }
    grow(parent, end, endLine)
  }

  private closeList(parent: Container): void {
    const { list } = parent
    if (list === undefined) return
    parent.list = undefined
    const { end, endLine, items, marker, spread, start } = list
    const node: List = {
      type: "list",
      ordered: Option.isSome(marker.start),
      start: marker.start,
      spread,
      children: items,
      span: { start, end }
    }
    parent.children.push(node)
    grow(parent, end, endLine)
  }

  // ---- leaves -----------------------------------------------------------------------------

  /** Prepares the innermost container for a child that starts on `line` and isn't an item of its open list. */
  private startBlock(line: number): void {
    const parent = at(this.containers, this.containers.length - 1)
    this.closeList(parent)
    if (!Arr.isReadonlyArrayEmpty(parent.children) && line > parent.endLine + 1) parent.spread = true
  }

  private addBlock(block: Block, startLine: number, endLine: number): void {
    this.startBlock(startLine)
    const parent = at(this.containers, this.containers.length - 1)
    this.checkDepth(parent.depth, block.span.start)
    parent.children.push(block)
    grow(parent, block.span.end, endLine)
  }

  private addPending(source: Source, out: Array<Inline>, depth: number): void {
    if (source.text !== "") this.pending.push({ source, out, depth })
  }

  private closeLeaf(): void {
    const { leaf } = this
    if (leaf === undefined) return
    this.leaf = undefined
    switch (leaf.kind) {
      case "paragraph":
        return this.closeParagraph(leaf)
      case "table": {
        const { align, end, endLine, rows, start, startLine } = leaf
        return this.addBlock({ type: "table", align, children: rows, span: { start, end } }, startLine, endLine)
      }
      default:
        return this.closeVerbatim(leaf)
    }
  }

  private closeVerbatim(leaf: Verbatim): void {
    const { endLine, kind, lines, start, startLine } = leaf
    if (kind === "fenced") {
      const info = Grammar.unescape(leaf.info).trim()
      const space = info.search(/[ \t]/)
      const lang = space < 0 ? info : info.slice(0, space)
      const meta = space < 0 ? "" : info.slice(space).trim()
      const span = { start, end: leaf.end }
      const value = lines.join("\n")
      this.addBlock({ type: "code", lang: nonEmpty(lang), meta: nonEmpty(meta), value, span }, startLine, endLine)
      return
    }
    if (kind === "html") {
      this.addBlock({ type: "html", value: lines.join("\n"), span: { start, end: leaf.end } }, startLine, endLine)
      return
    }
    if (kind === "math") {
      const value = lines.join("\n").trim()
      this.addBlock({ type: "math", value, span: { start, end: leaf.end } }, startLine, endLine)
      return
    }
    // Blank lines at the end are not part of indented code
    let blank = 0
    while (blank < lines.length - 1 && !/[^ \t]/.test(at(lines, lines.length - 1 - blank))) blank++
    lines.length -= blank
    const value = lines.join("\n")
    const span = { start, end: blank === 0 ? leaf.end : this.endBefore(leaf.end, blank) }
    this.addBlock({ type: "code", lang: Option.none(), meta: Option.none(), value, span }, startLine, endLine - blank)
  }

  /** The end of the line `count` lines before the one that ends at `end`. */
  private endBefore(end: number, count: number): number {
    let pos = end
    for (let i = 0; i < count; i++) {
      while (!C.isLineEnding(this.input.charCodeAt(pos - 1))) pos--
      pos--
      if (this.input.charCodeAt(pos) === C.Newline && this.input.charCodeAt(pos - 1) === C.Return) pos--
    }
    return pos
  }

  private closeParagraph(leaf: Paragraph): void {
    const text = this.takeDefinitions(leaf)
    if (text === undefined) return
    const { endLine, startLine } = text
    const source =
      this.settings.taskListItems && startLine === leaf.startLine ? this.takeCheckbox(text.source) : text.source
    const start = numberAt(source.offsets, 0)
    const children: Array<Inline> = []
    this.addBlock({ type: "paragraph", children, span: { start, end: text.end } }, startLine, endLine)
    this.addPending(source, children, this.depth + 1)
  }

  /** Takes the `[ ]` or `[x]` that makes a list item a task from the start of its first paragraph. */
  private takeCheckbox(source: Source): Source {
    const container = at(this.containers, this.containers.length - 1)
    if (container.kind !== "item" || !Arr.isReadonlyArrayEmpty(container.children) || container.list !== undefined) {
      return source
    }
    const checkbox = /^\[([ xX])\][ \t\n]+/.exec(source.text)
    if (checkbox === null) return source
    container.checked = Option.some(checkbox[1] !== " ")
    return sliceSource(source, checkbox[0].length)
  }

  /**
   * Takes the link reference definitions from the start of a paragraph, and
   * returns the text left; `undefined` if there is none.
   */
  private takeDefinitions(
    leaf: Paragraph
  ): (Extent & { readonly source: Source; readonly startLine: number }) | undefined {
    const { ends, starts } = leaf
    const last = ends.length - 1
    const end = this.trimEnd(numberAt(starts, last), numberAt(ends, last))
    ends[last] = end
    const endLine = leaf.startLine + last
    const source = this.sourceOf(starts, ends)
    if (source.text.charCodeAt(0) !== C.BracketOpen) return { source, end, endLine, startLine: leaf.startLine }
    const state = Grammar.stateOf(source.text)
    let taken = 0
    let { startLine } = leaf
    while (source.text.charCodeAt(taken) === C.BracketOpen) {
      const definition = Grammar.runAt(Grammar.definition, state, taken)
      if (definition === Fail) break
      const lines = countLines(source.text, taken, definition.end)
      this.addDefinition(
        definition,
        offsetIn(source, taken),
        offsetIn(source, definition.end - 1) + 1,
        startLine,
        lines
      )
      startLine += lines + 1
      taken = state.pos
    }
    if (taken >= source.text.length) return undefined
    return { source: sliceSource(source, taken), end, endLine, startLine }
  }

  private addDefinition(found: Grammar.Definition, start: number, end: number, line: number, lines: number): void {
    const { label, title, url } = found
    const key = Grammar.normalizeLabel(label)
    // The first definition of a label wins
    if (!this.links.has(key)) this.links.set(key, { url, title })
    const identifier = Grammar.identifierOf(label)
    const node: Definition = { type: "definition", identifier, label, url, title, span: { start, end } }
    this.addBlock(node, line, line + lines)
  }

  /** The text of a paragraph's lines. */
  private sourceOf(starts: ReadonlyArray<number>, ends: ReadonlyArray<number>): Source {
    const { input } = this
    const texts: Array<string> = []
    const textStarts: Array<number> = []
    const offsets: Array<number> = []
    let length = 0
    for (let i = 0; i < starts.length; i++) {
      const start = numberAt(starts, i)
      const end = numberAt(ends, i)
      texts.push(input.slice(start, end))
      // A line that follows the last one in the input needs no entry of its own
      if (i === 0 || start !== numberAt(ends, i - 1) + 1) {
        textStarts.push(length)
        offsets.push(start)
      }
      length += end - start + 1
    }
    return { text: texts.join("\n"), starts: textStarts, offsets }
  }

  // ---- tables --------------------------------------------------------------------------------

  /** Makes the paragraph's last line the header of a table, if this line is its delimiter row. */
  private openTable(): boolean {
    const { leaf } = this
    if (leaf?.kind !== "paragraph") return false
    const align = this.run(Grammar.delimiterRow)
    if (align === Fail) return false
    const last = leaf.starts.length - 1
    const start = numberAt(leaf.starts, last)
    const headerEnd = this.trimEnd(start, numberAt(leaf.ends, last))
    const header = this.cellsOf(start, headerEnd)
    if (header.length !== align.length) return false
    leaf.starts.pop()
    leaf.ends.pop()
    if (last === 0) this.leaf = undefined
    else this.closeLeaf()
    const startLine = this.line - 1
    const end = this.trimEnd(this.text, this.lineEnd)
    const table: OpenTable = { kind: "table", start, startLine, align, rows: [], end, endLine: this.line }
    this.leaf = table
    this.pushRow(table, header, start, headerEnd)
    return true
  }

  private addRow(table: OpenTable): void {
    const end = this.trimEnd(this.text, this.lineEnd)
    this.pushRow(table, this.cellsOf(this.text, end), this.text, end)
    table.end = end
    table.endLine = this.line
  }

  /** Adds a row, without the cells that have no column. */
  private pushRow(table: OpenTable, cells: ReadonlyArray<Source>, start: number, end: number): void {
    const depth = this.depth + 2
    this.checkDepth(depth, start)
    const children = Arr.take(cells, table.align.length).map((source): TableCell => {
      const content: Array<Inline> = []
      this.addPending(source, content, depth + 1)
      const from = numberAt(source.offsets, 0)
      const to = source.text === "" ? from : offsetIn(source, source.text.length - 1) + 1
      return { type: "tableCell", children: content, span: { start: from, end: to } }
    })
    table.rows.push({ type: "tableRow", children, span: { start, end } })
  }

  /** The cells of a row, split at each `|` that isn't escaped. */
  private cellsOf(from: number, lineEnd: number): ReadonlyArray<Source> {
    const { input } = this
    const cells: Array<Source> = []
    const end = this.trimEnd(from, lineEnd)
    let start = input.charCodeAt(from) === C.Pipe ? from + 1 : from
    let escapes: Array<number> = []
    for (let pos = start; pos < end; pos++) {
      const c = input.charCodeAt(pos)
      if (c === C.Backslash && pos + 1 < end) {
        if (input.charCodeAt(pos + 1) === C.Pipe) escapes.push(pos)
        pos++
      } else if (c === C.Pipe) {
        cells.push(this.cellOf(start, pos, escapes))
        start = pos + 1
        escapes = []
      }
    }
    if (start < end) cells.push(this.cellOf(start, end, escapes))
    return cells
  }

  /** The text of a cell, without the backslashes at `escapes`. */
  private cellOf(from: number, to: number, escapes: ReadonlyArray<number>): Source {
    const { input } = this
    let start = from
    while (start < to && C.isBlank(input.charCodeAt(start))) start++
    const end = this.trimEnd(start, to)
    const starts = [0]
    const offsets = [start]
    let text = ""
    let done = start
    for (const escape of escapes) {
      text += input.slice(done, escape)
      done = escape + 1
      starts.push(text.length)
      offsets.push(done)
    }
    return { text: text + input.slice(done, end), starts, offsets }
  }
}

const closeRaw = /<\/(?:script|pre|style|textarea)>/i

const nonEmpty = (text: string): Option.Option<string> => (text === "" ? Option.none() : Option.some(text))

const isSameList = (a: Grammar.ListMarker, b: Grammar.ListMarker): boolean => a.delimiter === b.delimiter

const grow = (extent: Extent, end: number, endLine: number): void => {
  extent.end = Math.max(extent.end, end)
  extent.endLine = Math.max(extent.endLine, endLine)
}

const countLines = (text: string, start: number, end: number): number => {
  let count = 0
  for (let pos = text.indexOf("\n", start); pos >= 0 && pos < end; pos = text.indexOf("\n", pos + 1)) count++
  return count
}

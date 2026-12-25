/**
 * The inline phase: a leaf block's text to its inline nodes, by the
 * algorithm of CommonMark's appendix. One pass over the text makes a flat,
 * linked list of pieces; a `]` or the end of the text pairs up the delimiter
 * runs before it (`*`, `_`, `~`), moving what lies between a pair into a
 * piece of its own. A second pass builds the nodes that are returned.
 *
 * Neither recurses, and each remembers what a search has ruled out (closers
 * that don't occur, delimiters with no opener), so the time is linear
 * whatever the text.
 */
import * as Arr from "effect/Array"
import * as Option from "effect/Option"
import { Fail } from "../../Input.js"
import type { State } from "../../Input.js"
import type { Inline, Span } from "../../Markdown.js"
import { at, lastAtMost, numberAt } from "../array.js"
import * as C from "./characters.js"
import * as Grammar from "./grammar.js"
import * as Literals from "./literals.js"
import type { Settings } from "./settings.js"
import type { Source } from "./source.js"
import { offsetIn } from "./source.js"

/** The definitions of a document, by normalized label. */
export interface References {
  readonly links: ReadonlyMap<string, Grammar.Target>
  readonly footnotes: ReadonlySet<string>
}

/**
 * `source` is text as it was written; `text` is text that stands for
 * something else in the source, such as an escape.
 */
type Kind =
  | "source"
  | "text"
  | "break"
  | "code"
  | "html"
  | "math"
  | "emphasis"
  | "strong"
  | "delete"
  | "link"
  | "image"
  | "footnote"

/** A part of the text: a node of the linked list, and of the tree it becomes. */
class Piece {
  readonly kind: Kind
  start: number
  end: number
  /** The text of a `text`, `code`, `html` or `math`, the URL of a `link` or `image`, the label of a `footnote`. */
  readonly value: string
  readonly title: Option.Option<string>
  previous: Piece | undefined = undefined
  next: Piece | undefined = undefined
  first: Piece | undefined = undefined
  last: Piece | undefined = undefined
  constructor(kind: Kind, start: number, end: number, value = "", title: Option.Option<string> = Option.none()) {
    this.kind = kind
    this.start = start
    this.end = end
    this.value = value
    this.title = title
  }
}

const append = (parent: Piece, piece: Piece): void => {
  piece.previous = parent.last
  piece.next = undefined
  if (parent.last === undefined) parent.first = piece
  else parent.last.next = piece
  parent.last = piece
}

const unlink = (parent: Piece, piece: Piece): void => {
  if (piece.previous === undefined) parent.first = piece.next
  else piece.previous.next = piece.next
  if (piece.next === undefined) parent.last = piece.previous
  else piece.next.previous = piece.previous
}

/** Moves the pieces between `opener` and `closer` (the end of the list if there is none) into `node`, put in their place. */
const wrap = (parent: Piece, node: Piece, opener: Piece, closer: Piece | undefined): void => {
  const first = opener.next
  if (first !== undefined && first !== closer) {
    const last = closer === undefined ? parent.last : closer.previous
    node.first = first
    node.last = last
    first.previous = undefined
    if (last !== undefined) last.next = undefined
  }
  opener.next = node
  node.previous = opener
  node.next = closer
  if (closer === undefined) parent.last = node
  else closer.previous = node
}

/** A run of `*`, `_` or `~` that may open or close. */
interface Delimiter {
  readonly char: number
  /** The part of the run not used yet. */
  readonly piece: Piece
  /** Where the run started, and its length then. */
  readonly start: number
  readonly length: number
  readonly opens: boolean
  readonly closes: boolean
  previous: Delimiter | undefined
  next: Delimiter | undefined
}

/** Whether two runs pair up, by CommonMark's rule of three; a strikethrough's must be as long as each other. */
const pairs = (opener: Delimiter, closer: Delimiter): boolean => {
  if (!opener.opens || opener.char !== closer.char) return false
  if (closer.char === C.Tilde) return opener.length === closer.length
  return !(opener.closes || closer.opens) || closer.length % 3 === 0 || (opener.length + closer.length) % 3 !== 0
}

/** Closers with the same key pair up with the same openers. */
const pairingKey = (closer: Delimiter): number =>
  closer.char * 8 + (closer.char === C.Tilde ? closer.length : (closer.opens ? 3 : 0) + (closer.length % 3))

/** A `[` or `![` that may start a link or an image. */
interface Bracket {
  readonly piece: Piece
  readonly image: boolean
  /** The top of the delimiter stack when it was read. */
  readonly delimiters: Delimiter | undefined
  /** Whether another bracket follows it, so that its text can't be a label. */
  containsBracket: boolean
}

const isSpecial = (settings: Settings): Uint8Array => {
  const table = new Uint8Array(128)
  for (const c of [
    C.Newline,
    C.Bang,
    C.Ampersand,
    C.Star,
    C.Less,
    C.BracketOpen,
    C.Backslash,
    C.BracketClose,
    C.Underscore,
    C.Backtick
  ]) {
    table[c] = 1
  }
  if (settings.strikethrough) table[C.Tilde] = 1
  if (settings.math) table[C.Dollar] = 1
  return table
}

/** Parses the inline content of a document's leaf blocks. */
export class Inlines {
  private readonly settings: Settings
  private readonly references: References
  private readonly special: Uint8Array
  constructor(settings: Settings, references: References) {
    this.settings = settings
    this.references = references
    this.special = isSpecial(settings)
  }

  /**
   * Parses `source` into `out`, whose nodes are at `depth`. Returns the
   * offset of a node nested deeper than the limit, or `undefined`.
   */
  parse(source: Source, input: string, depth: number, out: Array<Inline>): number | undefined {
    const root = new Reader(source.text, this.settings, this.references, this.special).read()
    return new Builder(source, input, this.settings).build(root, depth, out)
  }
}

class Reader {
  private readonly text: string
  private readonly state: State<string>
  private readonly settings: Settings
  private readonly references: References
  private readonly special: Uint8Array
  private readonly root: Piece
  private pos = 0
  private delimiters: Delimiter | undefined = undefined
  private readonly brackets: Array<Bracket> = []
  /** The `[`s below this index in `brackets` hold a link, so they can't start one. */
  private inactive = 0
  /** Where each length of backtick run last starts; made at the first run. */
  private lastTicks: Map<number, number> | undefined = undefined
  /** Where each closer of raw HTML last starts. */
  private readonly lastClose = new Map<string, number>()
  private readonly urls: Literals.Urls | undefined
  private nextUrl: number

  constructor(text: string, settings: Settings, references: References, special: Uint8Array) {
    this.text = text
    this.state = Grammar.stateOf(text)
    this.settings = settings
    this.references = references
    this.special = special
    this.root = new Piece("source", 0, text.length)
    this.urls =
      settings.autolinkLiterals && Literals.mayHave(text) ? new Literals.Urls(this.state, C.Newline) : undefined
    this.nextUrl = this.urls === undefined ? text.length : this.urls.next(0)
  }

  read(): Piece {
    const { text } = this
    while (this.pos < text.length) {
      if (this.pos >= this.nextUrl && this.readUrl()) continue
      const c = text.charCodeAt(this.pos)
      if (c >= 128 || this.special[c] === 0) this.readText()
      else this.readSpecial(c)
    }
    this.pairDelimiters(undefined)
    return this.root
  }

  private add(kind: Kind, end: number, value?: string): Piece {
    const piece = new Piece(kind, this.pos, end, value)
    append(this.root, piece)
    this.pos = end
    return piece
  }

  /** Ordinary characters up to the next special one, but for newlines that only end a line. */
  private readText(): void {
    const { nextUrl, special, text } = this
    let end = this.pos + 1
    for (; end < nextUrl; end++) {
      const c = text.charCodeAt(end)
      if (c < 128 && special[c] === 1 && (c !== C.Newline || text.charCodeAt(end - 1) === C.Space)) break
    }
    this.add("source", end)
  }

  private readSpecial(c: number): void {
    switch (c) {
      case C.Newline:
        return this.readNewline()
      case C.Backslash:
        return this.readBackslash()
      case C.Backtick:
        return this.readCode()
      case C.Dollar:
        return this.readMath()
      case C.Ampersand:
        return this.readEntity()
      case C.Less:
        return this.readAngle()
      case C.BracketOpen:
        return this.openBracket(false)
      case C.Bang:
        if (this.text.charCodeAt(this.pos + 1) === C.BracketOpen) return this.openBracket(true)
        return void this.add("source", this.pos + 1)
      case C.BracketClose:
        return this.closeBracket()
      default:
        return this.readDelimiter(c)
    }
  }

  /** A URL at `nextUrl`. After an open bracket it waits, as the bracket may become a link's text. */
  private readUrl(): boolean {
    if (this.urls === undefined) return false
    // A code span or a link may have passed it
    if (this.nextUrl < this.pos) this.nextUrl = this.urls.next(this.pos)
    if (this.nextUrl !== this.pos) return false
    const url = Arr.isReadonlyArrayEmpty(this.brackets) ? this.urls.read(this.pos) : undefined
    this.nextUrl = this.urls.next(url === undefined ? this.pos + 1 : url.end)
    if (url === undefined) return false
    append(this.add("link", url.end, url.url), new Piece("source", url.start, url.end))
    return true
  }

  /** A line ending after a space, or right after something that isn't text: a hard break after two spaces. */
  private readNewline(): void {
    const { last } = this.root
    let start = this.pos
    if (last !== undefined && last.kind === "source") {
      while (start > last.start && this.text.charCodeAt(start - 1) === C.Space) start--
      last.end = start
      if (start === last.start) unlink(this.root, last)
    }
    const isHard = this.pos - start >= 2
    const end = this.pos + 1
    if (isHard) this.pos = start
    this.add(isHard ? "break" : "source", end)
  }

  private readBackslash(): void {
    const next = this.text.charCodeAt(this.pos + 1)
    if (next === C.Newline) this.add("break", this.pos + 2)
    else if (C.isAsciiPunctuation(next)) this.add("text", this.pos + 2, this.text.charAt(this.pos + 1))
    else this.add("source", this.pos + 1)
  }

  private readEntity(): void {
    const value = Grammar.runAt(Grammar.entity, this.state, this.pos)
    if (value === Fail) this.add("source", this.pos + 1)
    else this.add("text", this.state.pos, value)
  }

  private runEnd(char: number, start: number): number {
    let end = start
    while (this.text.charCodeAt(end) === char) end++
    return end
  }

  private readCode(): void {
    const { pos, text } = this
    this.lastTicks ??= this.findTicks(pos)
    const open = this.runEnd(C.Backtick, pos)
    if ((this.lastTicks.get(open - pos) ?? -1) < open) return void this.add("source", open)
    let start = open
    let end = open
    while (end - start !== open - pos || start === open) {
      start = text.indexOf("`", end)
      end = this.runEnd(C.Backtick, start)
    }
    const code = text.slice(open, start).replaceAll("\n", " ")
    const isPadded = code.startsWith(" ") && code.endsWith(" ") && /[^ ]/.test(code)
    this.add("code", end, isPadded ? code.slice(1, -1) : code)
  }

  private findTicks(from: number): Map<number, number> {
    const last = new Map<number, number>()
    for (let start = from; start >= 0;) {
      const end = this.runEnd(C.Backtick, start)
      last.set(end - start, start)
      start = this.text.indexOf("`", end)
    }
    return last
  }

  /** `$…$` or `$$…$$`. Only the next `$` can close the first, so that prices stay text. */
  private readMath(): void {
    const { pos, text } = this
    const open = this.runEnd(C.Dollar, pos)
    const close = open - pos > 2 ? -1 : open - pos === 2 ? this.displayEnd(open) : this.dollarEnd(open)
    if (close < 0) return void this.add("source", open)
    this.add("math", close + open - pos, text.slice(open, close).trim())
  }

  private displayEnd(open: number): number {
    const close = C.findDollars(this.text, open, this.text.length)
    return close >= 0 && /\S/.test(this.text.slice(open, close)) ? close : -1
  }

  private dollarEnd(open: number): number {
    const { text } = this
    if (C.isWhitespace(C.codePointAfter(text, open))) return -1
    let close = open
    while (close < text.length && text.charCodeAt(close) !== C.Dollar) {
      close += text.charCodeAt(close) === C.Backslash ? 2 : 1
    }
    const isClosed =
      close < text.length &&
      !C.isWhitespace(C.codePointBefore(text, close)) &&
      !C.isDigit(C.codePointAfter(text, close + 1))
    return isClosed ? close : -1
  }

  /** An autolink or raw HTML. */
  private readAngle(): void {
    const { pos, state, text } = this
    const link = Grammar.runAt(Grammar.autolink, state, pos)
    if (link !== Fail) {
      const piece = this.add("link", state.pos, link.url)
      append(piece, new Piece("text", pos + 1, state.pos - 1, link.text))
      return
    }
    if (!this.settings.html) return void this.add("source", pos + 1)
    const end = Grammar.runAt(Grammar.htmlTag, state, pos) === Fail ? this.htmlSpanEnd() : state.pos
    if (end < 0) this.add("source", pos + 1)
    else this.add("html", end, text.slice(pos, end))
  }

  /** Where the comment, instruction, declaration or `CDATA` here ends, or -1. */
  private htmlSpanEnd(): number {
    const { pos, state, text } = this
    // `<!-->` and `<!--->` are whole comments
    const short = /^<!---?>/.exec(text.slice(pos, pos + 6))
    if (short !== null) return pos + short[0].length
    for (const { close, open } of Grammar.htmlSpans) {
      if (Grammar.runAt(open, state, pos) === Fail) continue
      let last = this.lastClose.get(close)
      if (last === undefined) this.lastClose.set(close, (last = text.lastIndexOf(close)))
      return last < state.pos ? -1 : text.indexOf(close, state.pos) + close.length
    }
    return -1
  }

  private readDelimiter(char: number): void {
    const { pos, text } = this
    const end = this.runEnd(char, pos)
    const before = C.codePointBefore(text, pos)
    const after = C.codePointAfter(text, end)
    const piece = this.add("source", end)
    if (char === C.Tilde && end - pos > 2) return
    const spaceBefore = C.isWhitespace(before)
    const spaceAfter = C.isWhitespace(after)
    const punctuationBefore = C.isPunctuation(before)
    const punctuationAfter = C.isPunctuation(after)
    const left = !spaceAfter && (!punctuationAfter || spaceBefore || punctuationBefore)
    const right = !spaceBefore && (!punctuationBefore || spaceAfter || punctuationAfter)
    const isWord = char === C.Underscore
    const opens = left && (!isWord || !right || punctuationBefore)
    const closes = right && (!isWord || !left || punctuationAfter)
    if (!opens && !closes) return
    const previous = this.delimiters
    const delimiter = { char, piece, start: pos, length: end - pos, opens, closes, previous, next: undefined }
    if (previous !== undefined) previous.next = delimiter
    this.delimiters = delimiter
  }

  private removeDelimiter(delimiter: Delimiter): void {
    if (delimiter.previous !== undefined) delimiter.previous.next = delimiter.next
    if (delimiter.next === undefined) this.delimiters = delimiter.previous
    else delimiter.next.previous = delimiter.previous
  }

  /** The nearest run before `closer`, above `bottom` and from `floor` on, that it closes. */
  private openerOf(closer: Delimiter, bottom: Delimiter | undefined, floor: number): Delimiter | undefined {
    let opener = closer.previous
    while (opener !== bottom && opener !== undefined && opener.start >= floor) {
      if (pairs(opener, closer)) return opener
      opener = opener.previous
    }
    return undefined
  }

  /** Pairs up the delimiter runs above `bottom` on the stack, and takes them off it. */
  private pairDelimiters(bottom: Delimiter | undefined): void {
    /** For each {@link pairingKey}, where the openers not yet ruled out start. */
    const floors = new Map<number, number>()
    let closer = this.delimiters
    if (closer === bottom) return
    while (closer !== undefined && closer.previous !== bottom) closer = closer.previous
    while (closer !== undefined) {
      if (!closer.closes) {
        closer = closer.next
        continue
      }
      const key = pairingKey(closer)
      const opener = this.openerOf(closer, bottom, floors.get(key) ?? 0)
      if (opener === undefined) {
        floors.set(key, closer.start)
        if (!closer.opens) this.removeDelimiter(closer)
        closer = closer.next
      } else closer = this.pair(opener, closer)
    }
    this.delimiters = bottom
    if (bottom !== undefined) bottom.next = undefined
  }

  /** Puts what lies between two runs in emphasis; returns the closer to go on with. */
  private pair(opener: Delimiter, closer: Delimiter): Delimiter | undefined {
    const from = opener.piece
    const to = closer.piece
    const isStrikethrough = closer.char === C.Tilde
    const isDouble = from.end - from.start >= 2 && to.end - to.start >= 2
    const used = isDouble ? 2 : 1
    const node = new Piece(
      isStrikethrough ? "delete" : isDouble ? "strong" : "emphasis",
      from.end - used,
      to.start + used
    )
    from.end -= used
    to.start += used
    wrap(this.root, node, from, to)
    // The runs in between have no partner
    opener.next = closer
    closer.previous = opener
    if (from.start === from.end) {
      unlink(this.root, from)
      this.removeDelimiter(opener)
    }
    if (to.start < to.end) return closer
    unlink(this.root, to)
    this.removeDelimiter(closer)
    return closer.next
  }

  private openBracket(image: boolean): void {
    const outer = Arr.last(this.brackets)
    if (Option.isSome(outer)) outer.value.containsBracket = true
    const piece = this.add("source", this.pos + (image ? 2 : 1))
    this.brackets.push({ piece, image, delimiters: this.delimiters, containsBracket: false })
  }

  private closeBracket(): void {
    const { pos } = this
    const opener = this.brackets.pop()
    if (opener === undefined) return void this.add("source", pos + 1)
    const isActive = opener.image || this.brackets.length >= this.inactive
    this.inactive = Math.min(this.inactive, this.brackets.length)
    const target = isActive ? this.readTarget(opener) : undefined
    if (target !== undefined) return this.closeLink(opener, target)
    this.state.pos = pos + 1
    if (this.settings.footnotes && this.closeFootnote(opener)) return
    this.add("source", pos + 1)
  }

  private closeLink(opener: Bracket, target: Grammar.Target): void {
    const { piece } = opener
    this.pairDelimiters(opener.delimiters)
    const link = new Piece(opener.image ? "image" : "link", piece.start, this.state.pos, target.url, target.title)
    wrap(this.root, link, piece, undefined)
    unlink(this.root, piece)
    if (!opener.image) this.inactive = this.brackets.length
    this.pos = this.state.pos
  }

  /** What the `]` here links to, leaving `state` after it: from `(url)`, `[label]`, or the bracketed text as a label. */
  private readTarget(opener: Bracket): Grammar.Target | undefined {
    const { pos, state, text } = this
    const after = pos + 1
    const next = text.charCodeAt(after)
    if (next === C.ParenOpen) {
      const target = Grammar.runAt(Grammar.inlineTarget, state, after)
      if (target !== Fail) return target
    }
    const { links } = this.references
    if (next === C.BracketOpen) {
      const label = Grammar.runAt(Grammar.label, state, after)
      if (label !== Fail) return links.get(Grammar.normalizeLabel(label))
      if (text.charCodeAt(after + 1) === C.BracketClose) state.pos = after + 2
    } else state.pos = after
    const start = opener.piece.end
    if (opener.containsBracket || pos - start > Grammar.maxLabel || links.size === 0) return undefined
    return links.get(Grammar.normalizeLabel(text.slice(start, pos)))
  }

  /**
   * A footnote reference, `[^label]`. As on GitHub, one to a footnote that
   * isn't defined is text, whatever syntax its label has.
   */
  private closeFootnote(opener: Bracket): boolean {
    const { pos, text } = this
    const start = opener.piece.end
    const isFootnote = !opener.containsBracket && text.charCodeAt(start) === C.Caret
    if (!isFootnote || pos - start > Grammar.maxLabel + 1) return false
    const label = text.slice(start + 1, pos)
    if (label === "" || /[ \t\n]/.test(label)) return false
    const isDefined = this.references.footnotes.has(Grammar.normalizeLabel(label))
    const piece = new Piece(isDefined ? "footnote" : "source", start - 1, pos + 1, label)
    this.delimiters = opener.delimiters
    if (this.delimiters !== undefined) this.delimiters.next = undefined
    // `![^label]` is a `!` before a footnote
    opener.piece.end = start - 1
    opener.piece.next = undefined
    this.root.last = opener.piece
    if (!opener.image) unlink(this.root, opener.piece)
    append(this.root, piece)
    this.pos = pos + 1
    return true
  }
}

const isText = (piece: Piece): boolean => piece.kind === "source" || piece.kind === "text"

/** Pieces whose nodes are being built. */
interface Level {
  next: Piece | undefined
  readonly out: Array<Inline>
  readonly depth: number
  readonly inLink: boolean
}

/** Adjacent text pieces as one string that knows where it came from. */
interface Merged {
  readonly value: string
  readonly pieces: ReadonlyArray<Piece>
  /** Where in `value` each piece starts. */
  readonly starts: ReadonlyArray<number>
}

class Builder {
  private readonly source: Source
  private readonly input: string
  private readonly settings: Settings
  constructor(source: Source, input: string, settings: Settings) {
    this.source = source
    this.input = input
    this.settings = settings
  }

  build(root: Piece, depth: number, out: Array<Inline>): number | undefined {
    const levels: Array<Level> = [{ next: root.first, out, depth, inLink: false }]
    while (Arr.isArrayNonEmpty(levels)) {
      const level = at(levels, levels.length - 1)
      const piece = level.next
      if (piece === undefined) {
        levels.pop()
        continue
      }
      const span = this.spanOf(piece.start, piece.end)
      if (level.depth > this.settings.maxDepth) return span.start
      if (isText(piece)) {
        const tooDeep = this.addText(level, piece)
        if (tooDeep !== undefined) return tooDeep
        continue
      }
      level.next = piece.next
      const children: Array<Inline> = []
      const node = this.nodeOf(piece, span, children)
      level.out.push(node)
      if ("children" in node) {
        levels.push({
          next: piece.first,
          out: children,
          depth: level.depth + 1,
          inLink: level.inLink || piece.kind === "link"
        })
      }
    }
    return undefined
  }

  private nodeOf(piece: Piece, span: Span, children: ReadonlyArray<Inline>): Inline {
    const { title, value } = piece
    switch (piece.kind) {
      case "break":
        return { type: "break", span }
      case "code":
        return { type: "inlineCode", value, span }
      case "html":
        return { type: "html", value, span }
      case "math":
        return { type: "inlineMath", value, span }
      case "emphasis":
      case "strong":
      case "delete":
        return { type: piece.kind, children, span }
      case "link":
        return { type: "link", url: value, title, children, span }
      case "image":
        return { type: "image", url: value, title, alt: this.plainText(piece), span }
      case "footnote":
        return { type: "footnoteReference", identifier: Grammar.identifierOf(value), label: value, span }
      default:
        return { type: "text", value: this.textOf(piece), span }
    }
  }

  private textOf(piece: Piece): string {
    return piece.kind === "source" ? this.source.text.slice(piece.start, piece.end) : piece.value
  }

  /** Adds the text from `first` on as one node, or with the links that autolink literals make in it. */
  private addText(level: Level, first: Piece): number | undefined {
    const { out } = level
    let last = first
    let value = this.textOf(first)
    const pieces = [first]
    const starts = [0]
    while (last.next !== undefined && isText(last.next)) {
      last = last.next
      pieces.push(last)
      starts.push(value.length)
      value += this.textOf(last)
    }
    level.next = last.next
    const text = { value, pieces, starts }
    let from = 0
    if (this.settings.autolinkLiterals && !level.inLink && Literals.mayHave(value)) {
      for (const { end, start, url } of Literals.findAll(value, C.codePointBefore(this.source.text, first.start))) {
        this.addSlice(out, text, from, start)
        const children: Array<Inline> = []
        this.addSlice(children, text, start, end)
        const span = at(children, 0).span
        if (level.depth >= this.settings.maxDepth) return span.start
        out.push({ type: "link", url, title: Option.none(), children, span })
        from = end
      }
    }
    this.addSlice(out, text, from, value.length)
    return undefined
  }

  private addSlice(out: Array<Inline>, text: Merged, start: number, end: number): void {
    if (start >= end) return
    const first = lastAtMost(text.starts, start)
    const last = lastAtMost(text.starts, end - 1)
    const from = at(text.pieces, first)
    const to = at(text.pieces, last)
    // Text that stands for something else in the source is not divided
    const spanStart = from.kind === "source" ? from.start + start - numberAt(text.starts, first) : from.start
    const spanEnd = to.kind === "source" ? to.start + end - numberAt(text.starts, last) : to.end
    out.push({ type: "text", value: text.value.slice(start, end), span: this.spanOf(spanStart, spanEnd) })
  }

  /** The text of an image's description, without its markup. */
  private plainText(image: Piece): string {
    let out = ""
    const pending = [image.first]
    while (Arr.isArrayNonEmpty(pending)) {
      const piece = pending.pop()
      if (piece === undefined) continue
      pending.push(piece.next)
      if (piece.first !== undefined) pending.push(piece.first)
      else if (piece.kind === "break") out += "\n"
      else if (piece.kind === "source" || piece.kind === "text" || piece.kind === "code" || piece.kind === "math") {
        out += this.textOf(piece)
      }
    }
    return out
  }

  /** The span in the input of a stretch of the text. */
  private spanOf(start: number, end: number): Span {
    const from = offsetIn(this.source, start)
    if (end <= start) return { start: from, end: from }
    const last = offsetIn(this.source, end - 1)
    const isCrLf = this.input.charCodeAt(last) === C.Return && this.input.charCodeAt(last + 1) === C.Newline
    return { start: from, end: last + (isCrLf ? 2 : 1) }
  }
}

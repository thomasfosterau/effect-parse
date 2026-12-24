/**
 * GFM's autolink literals: URLs and email addresses that link without `<>`.
 * The rules are those of cmark-gfm, whose spec gives them by example.
 *
 * URLs are found while the text is read, as they may hold characters that
 * would otherwise be syntax (`_`). Email addresses, and URLs after a `[`
 * that turned out to open nothing, are found in the finished text nodes.
 */
import { Fail } from "../../Input.js"
import type { State } from "../../Input.js"
import * as Ascii from "../../Ascii.js"
import * as Parser from "../../Parser.js"
import * as C from "./characters.js"
import * as Grammar from "./grammar.js"

export interface Literal {
  readonly start: number
  readonly end: number
  readonly url: string
}

const scheme = /*#__PURE__*/ Parser.alt(
  /*#__PURE__*/ Ascii.caseless("https://"),
  /*#__PURE__*/ Ascii.caseless("http://"),
  /*#__PURE__*/ Ascii.caseless("ftp://")
)
const www = /*#__PURE__*/ Ascii.caseless("www.")

const isHost = (text: string, pos: number): boolean => {
  const c = C.codePointAfter(text, pos)
  if (c < 0x80) return C.isAlphanumeric(c)
  return !C.isWhitespace(c) && !otherPunctuation.test(String.fromCodePoint(c))
}
// Symbols, which Markdown counts as punctuation, are allowed: `http://🍄.ga`
const otherPunctuation = /^\p{P}$/u

/** Whether a `www.` after `c` starts a link. */
const beforeWww = (c: number): boolean =>
  C.isWhitespace(c) || c === C.Star || c === C.Underscore || c === C.Tilde || c === C.ParenOpen

/** How many more `)` than `(` there are from `start` to `end`. */
const unopenedIn = (text: string, start: number, end: number): number => {
  let unopened = 0
  for (let i = start; i < end; i++) {
    const c = text.charCodeAt(i)
    if (c === C.ParenOpen) unopened--
    else if (c === C.ParenClose) unopened++
  }
  return unopened
}

/** Where the `;` before `end` starts, with all of what looks like a character reference before it. */
const semicolonStart = (text: string, start: number, end: number): number => {
  let from = end - 1
  while (from > start && C.isAlphanumeric(text.charCodeAt(from - 1))) from--
  return from < end - 1 && text.charCodeAt(from - 1) === C.Ampersand ? from - 1 : end - 1
}

/** Drops from the end of a link what more likely belongs to the sentence around it. */
const trimmed = (text: string, start: number, stop: number): number => {
  let end = stop
  let unopened = unopenedIn(text, start, stop)
  while (end > start) {
    const c = text.charCodeAt(end - 1)
    if (c === C.ParenClose) {
      if (unopened <= 0) return end
      unopened--
      end--
    } else if (c === C.Semicolon) end = semicolonStart(text, start, end)
    else if (trailing.includes(text.charAt(end - 1))) end--
    else return end
  }
  return end
}
const trailing = "?!.,:*_~'\""

/** Finds the URLs of one text, in order. */
export class Urls {
  readonly state: State<string>
  /**
   * A domain that starts before here is not one, for the underscore just
   * before here: what keeps a long run of them linear.
   */
  private invalidBefore = 0
  /** The character before the text. */
  private readonly before: number
  constructor(state: State<string>, before: number) {
    this.state = state
    this.before = before
  }

  /** The next offset from `from` where a URL may start; the end of the text if there is none. */
  next(from: number): number {
    const { end, input } = this.state
    for (let pos = from; pos < end; pos++) {
      const c = input.charCodeAt(pos) | 0x20
      if (c !== 0x77 && c !== 0x68 && c !== 0x66) continue
      const before = pos === 0 ? this.before : input.charCodeAt(pos - 1)
      if (c === 0x77) {
        if (beforeWww(before) && this.after(www, pos) > 0) return pos
      } else if (!C.isAlpha(before) && this.after(scheme, pos) > 0) return pos
    }
    return end
  }

  /** The URL that starts at `start`, which {@link next} returned, unless its domain is invalid. */
  read(start: number): Literal | undefined {
    const { end, input } = this.state
    const host = this.after(www, start)
    const isWww = host > 0
    const prefix = isWww ? host : this.after(scheme, start)
    if (!isWww && !isHost(input, prefix)) return undefined
    if (!this.isDomain(isWww ? start : prefix)) return undefined
    let stop = prefix
    for (; stop < end; stop++) {
      const c = input.charCodeAt(stop)
      if (c === C.Less || c === C.Space || (c >= C.Tab && c <= C.Return)) break
    }
    stop = trimmed(input, start, stop)
    if (stop <= prefix) return undefined
    const text = input.slice(start, stop)
    return { start, end: stop, url: isWww ? `http://${text}` : text }
  }

  /** Where `parser` ends when run at `offset`, or -1. */
  private after(parser: Parser.Parser<unknown>, offset: number): number {
    const pos = this.state.pos
    const matched = Grammar.runAt(parser, this.state, offset) !== Fail
    const end = this.state.pos
    this.state.pos = pos
    return matched ? end : -1
  }

  /** Whether the last two segments of the domain at `start` have no underscore. */
  private isDomain(start: number): boolean {
    if (start < this.invalidBefore) return false
    const { end, input } = this.state
    let underscore = -1
    let segment = start
    let previous = start
    for (let pos = start; pos < end; pos++) {
      const c = input.charCodeAt(pos)
      if (c === C.Underscore) underscore = pos
      else if (c === C.Dot) {
        previous = segment
        segment = pos + 1
      } else if (c !== C.Minus && !isHost(input, pos)) break
    }
    if (underscore < previous) return true
    this.invalidBefore = underscore + 1
    return false
  }
}

const isLocal = (c: number): boolean =>
  C.isAlphanumeric(c) || c === C.Dot || c === C.Plus || c === C.Minus || c === C.Underscore

/** The protocol that ends before `offset`: `mailto:` or `xmpp:`. */
const protocolBefore = (text: string, offset: number, from: number): string => {
  for (const protocol of protocols) {
    const start = offset - protocol.length
    if (start < from || text.slice(start, offset).toLowerCase() !== protocol) continue
    if (start === 0 || !C.isAlphanumeric(text.charCodeAt(start - 1))) return protocol
  }
  return ""
}
const protocols = ["mailto:", "xmpp:"]

/** The email address around the `@` at `at`, which starts no earlier than `from`. */
const emailAround = (text: string, at: number, from: number): Literal | undefined => {
  let start = at
  while (start > from && isLocal(text.charCodeAt(start - 1))) start--
  if (start === at) return undefined
  const protocol = protocolBefore(text, start, from)
  start -= protocol.length
  let end = at + 1
  let dots = 0
  for (; end < text.length; end++) {
    const c = text.charCodeAt(end)
    if (c === C.At) return undefined
    if (c === C.Dot && C.isAlphanumeric(text.charCodeAt(end + 1))) dots++
    else if (!C.isAlphanumeric(c) && c !== C.Minus && c !== C.Underscore && !(c === C.Slash && protocol === "xmpp:")) {
      break
    }
  }
  if (dots === 0 || !C.isAlphanumeric(text.charCodeAt(end - 1))) return undefined
  const address = text.slice(start, end)
  return { start, end, url: protocol === "" ? `mailto:${address}` : address }
}

/** Whether `text` may hold a URL or an address: a quick no for most text. */
export const mayHave = (text: string): boolean => /@|:\/\/|www\./i.test(text)

/** Every URL and email address in a finished text node after the character `before`, in order. */
export const findAll = (text: string, before: number): ReadonlyArray<Literal> => {
  const found: Array<Literal> = []
  const urls = new Urls(Grammar.stateOf(text), before)
  let from = 0
  let url = urls.next(0)
  let at = text.indexOf("@")
  while (url < text.length || at >= 0) {
    // An address may start before a URL inside it, such as `a.www.b@c.d`
    const isUrl = at < 0 || url < at
    const literal = isUrl ? urls.read(url) : emailAround(text, at, from)
    const next = isUrl ? url + 1 : at + 1
    if (literal !== undefined) {
      found.push(literal)
      from = literal.end
    }
    const past = Math.max(from, next)
    if (url < past) url = urls.next(past)
    if (at >= 0 && at < past) at = text.indexOf("@", past)
  }
  return found
}

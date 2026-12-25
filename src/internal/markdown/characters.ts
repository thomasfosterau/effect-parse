/** The classes of character that Markdown distinguishes, by code unit or code point. */

export const Tab = 0x09
export const Newline = 0x0a
export const Return = 0x0d
export const Space = 0x20
export const Bang = 0x21
export const Hash = 0x23
export const Dollar = 0x24
export const Ampersand = 0x26
export const ParenOpen = 0x28
export const ParenClose = 0x29
export const Star = 0x2a
export const Plus = 0x2b
export const Minus = 0x2d
export const Dot = 0x2e
export const Slash = 0x2f
export const Colon = 0x3a
export const Semicolon = 0x3b
export const Less = 0x3c
export const Equals = 0x3d
export const Greater = 0x3e
export const At = 0x40
export const BracketOpen = 0x5b
export const Backslash = 0x5c
export const BracketClose = 0x5d
export const Caret = 0x5e
export const Underscore = 0x5f
export const Backtick = 0x60
export const Pipe = 0x7c
export const Tilde = 0x7e

export const isAsciiPunctuation = (c: number): boolean =>
  (c >= 0x21 && c <= 0x2f) || (c >= 0x3a && c <= 0x40) || (c >= 0x5b && c <= 0x60) || (c >= 0x7b && c <= 0x7e)

export const isDigit = (c: number): boolean => c >= 0x30 && c <= 0x39

export const isAlpha = (c: number): boolean => (c >= 0x61 && c <= 0x7a) || (c >= 0x41 && c <= 0x5a)

export const isAlphanumeric = (c: number): boolean => isAlpha(c) || isDigit(c)

const otherPunctuation = /^[\p{P}\p{S}]$/u
const otherWhitespace = /^\p{Zs}$/u

export const isPunctuation = (c: number): boolean =>
  c < 0x80 ? isAsciiPunctuation(c) : otherPunctuation.test(String.fromCodePoint(c))

export const isWhitespace = (c: number): boolean =>
  c < 0x80 ? c === Space || (c >= Tab && c <= Return && c !== 0x0b) : otherWhitespace.test(String.fromCodePoint(c))

/** The code point that ends at `offset`; a newline at the start of the text. */
export const codePointBefore = (text: string, offset: number): number => {
  if (offset === 0) return Newline
  const unit = text.charCodeAt(offset - 1)
  if (unit < 0xdc00 || unit > 0xdfff || offset === 1) return unit
  const point = text.codePointAt(offset - 2)
  return point !== undefined && point > 0xffff ? point : unit
}

/** The code point at `offset`; a newline at the end of the text. */
export const codePointAfter = (text: string, offset: number): number => text.codePointAt(offset) ?? Newline

/** Where the next `$$` that isn't escaped starts, before `end`; -1 if there is none. */
export const findDollars = (text: string, start: number, end: number): number => {
  for (let pos = start; pos < end - 1; pos++) {
    const c = text.charCodeAt(pos)
    if (c === Backslash) pos++
    else if (c === Dollar && text.charCodeAt(pos + 1) === Dollar) return pos
  }
  return -1
}

/** Whether the character at `offset` follows an odd number of backslashes, none of them before `start`. */
export const isEscaped = (text: string, start: number, offset: number): boolean => {
  let pos = offset
  while (pos > start && text.charCodeAt(pos - 1) === Backslash) pos--
  return (offset - pos) % 2 === 1
}

/** A space or a tab. */
export const isBlank = (c: number): boolean => c === Space || c === Tab

export const isLineEnding = (c: number): boolean => c === Newline || c === Return

/** Whether a list item may start with `c`. */
export const isListMarker = (c: number): boolean => c === Minus || c === Plus || c === Star || isDigit(c)

/** Whether a table's delimiter row may start with `c`. */
export const isDelimiterRow = (c: number): boolean => c === Pipe || c === Colon || c === Minus

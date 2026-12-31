/**
 * Positions and source snippets for `ParseError`'s reports and LSP
 * diagnostics. Both read an input through an {@link Index}, built in one
 * walk and shared by every error of a parse.
 */
import * as Array from "effect/Array"
import * as Order from "effect/Order"
import * as Predicate from "effect/Predicate"
import type { Encoding } from "../Encoding.js"
import type { Input } from "../Input.js"
import type { LineColumn } from "../ParseError.js"
import { at, lastAtMost, numberAt } from "./array.js"
import * as text from "./text.js"

/** How often an {@link Index} records its running count, in code points. */
const Stride = 1024

/** Where the lines of a text are, and how many units (see {@link indexText}) come before an offset. */
export interface Index {
  readonly input: string | Uint8Array
  readonly encoding: Encoding<any>
  readonly measure: (codePoint: number) => number
  readonly starts: ReadonlyArray<number>
  /** The end of each line, before its terminator. */
  readonly ends: ReadonlyArray<number>
  /** Every {@link Stride}th code point's offset, and the units before it: what keeps lookups in a long line short. */
  readonly anchors: ReadonlyArray<number>
  readonly totals: ReadonlyArray<number>
}

/**
 * Indexes `input`, or gives `undefined` for one that isn't text. `measure`
 * is the length of a code point in the units to count (-1 is a malformed
 * unit). Lines end at `\n` or `\r\n` and, with `bareReturns`, at a `\r`.
 */
export const indexText = (
  input: Input,
  encoding: Encoding<any> | undefined,
  measure: (codePoint: number) => number,
  bareReturns: boolean
): Index | undefined => {
  const enc = Predicate.isString(input) ? text.string : encoding
  if (enc === undefined || !(Predicate.isString(input) || input instanceof Uint8Array)) return undefined
  const starts = [0]
  const ends: Array<number> = []
  const anchors: Array<number> = []
  const totals: Array<number> = []
  let count = 0
  let total = 0
  // The last `\r`, and the offset just after it
  let cr = -1
  let afterCr = -1
  text.walk(enc, input, 0, input.length, (cp, index, weight) => {
    if (count++ % Stride === 0) {
      anchors.push(index)
      totals.push(total)
    }
    total += measure(cp)
    if (cp === 13) {
      cr = index
      afterCr = index + weight
      if (!bareReturns) return
    } else if (cp !== 10) return
    if (cp === 10 && afterCr === index) {
      // The `\n` of a `\r\n`, whose `\r` may have ended the line already
      if (bareReturns) starts.pop()
      else ends.push(cr)
    } else ends.push(index)
    starts.push(index + weight)
  })
  ends.push(input.length)
  return { input, encoding: enc, measure, starts, ends, anchors, totals }
}

/** The units before `offset`. */
const unitsBefore = (index: Index, offset: number): number => {
  if (Array.isReadonlyArrayEmpty(index.anchors)) return 0
  const anchor = lastAtMost(index.anchors, offset)
  let units = numberAt(index.totals, anchor)
  text.walk(index.encoding, index.input, numberAt(index.anchors, anchor), offset, (cp) => {
    units += index.measure(cp)
  })
  return units
}

/** The 0-based line of `offset`, and the units before it on that line. */
const locate = (index: Index, offset: number) => {
  const at = Math.max(0, Math.min(offset, index.input.length))
  const line = lastAtMost(index.starts, at)
  return { line, units: unitsBefore(index, at) - unitsBefore(index, numberAt(index.starts, line)) }
}

/** The offset after the character at `offset`, which is `offset` itself at the end of a line. */
const characterEnd = (index: Index, offset: number): number => {
  const end = numberAt(index.ends, lastAtMost(index.starts, offset))
  let after = offset
  if (offset < end) {
    text.walk(index.encoding, index.input, offset, end, (_, position, weight) => {
      after = position + weight
      return false
    })
  }
  return after
}

// -----------------------------------------------------------------------------
// LSP
// -----------------------------------------------------------------------------

const utf8Length = (cp: number): number => (cp >= 0x10000 ? 4 : cp >= 0x800 || cp < 0 ? 3 : cp >= 0x80 ? 2 : 1)

/** The length of a code point in each LSP position encoding. */
export const codeUnits = {
  "utf-8": utf8Length,
  "utf-16": (cp: number): number => (cp >= 0x10000 ? 2 : 1),
  "utf-32": (): number => 1
}

interface Position {
  readonly line: number
  readonly character: number
}

interface Range {
  readonly start: Position
  readonly end: Position
}

/** The LSP range of the character at `offset`: empty at the end of a line. */
export const rangeAt = (index: Index, offset: number): Range => {
  const at = Math.max(0, Math.min(offset, index.input.length))
  const line = lastAtMost(index.starts, at)
  // A position inside a line's terminator is not one LSP has
  const start = Math.min(at, numberAt(index.ends, line))
  const position = (offset: number): Position => {
    const { line, units } = locate(index, offset)
    return { line, character: units }
  }
  return { start: position(start), end: position(characterEnd(index, start)) }
}

// -----------------------------------------------------------------------------
// Reports
// -----------------------------------------------------------------------------

/** An index for {@link snippet}, which counts in code points. */
export const indexLines = (input: Input, encoding: Encoding<any> | undefined): Index | undefined =>
  indexText(input, encoding, codeUnits["utf-32"], false)

/** The 1-based line and column of `offset`, as `ParseError.lineColumn` gives. */
export const lineColumnAt = (index: Index, offset: number): LineColumn => {
  const { line, units } = locate(index, offset)
  return { line: line + 1, column: units + 1 }
}

/** The parts of a report that can be styled. */
export type Role = "error" | "label" | "gutter" | "note"

/** How reports are drawn. */
export interface Layout {
  readonly style: (role: Role, text: string) => string
  readonly tabWidth: number
  readonly window: number
}

/** A marker to draw under the input: `^ text` for an error, `- text` for a label. */
export interface Mark {
  readonly role: "error" | "label"
  readonly offset: number
  readonly text: string
}

interface LocatedMark {
  readonly mark: Mark
  readonly line: number
  readonly column: number
}

/** By position; on a tie the label comes first, so that the error is drawn above it. */
const byPosition: Order.Order<LocatedMark> = (left, right) =>
  Order.Number(left.line, right.line) ||
  Order.Number(left.column, right.column) ||
  Order.Boolean(left.mark.role === "error", right.mark.role === "error")

/** Marks on one line that are close enough to share a window, by ascending column. */
interface Group {
  readonly line: number
  readonly marks: Array<LocatedMark>
}

const groupMarks = (index: Index, marks: ReadonlyArray<Mark>, window: number): Array<Group> => {
  const located = Array.sort(
    marks.map((mark): LocatedMark => {
      const line = lastAtMost(index.starts, mark.offset)
      return { mark, line, column: locate(index, Math.min(mark.offset, numberAt(index.ends, line))).units }
    }),
    byPosition
  )
  const groups: Array<Group> = []
  let last = -1
  for (const mark of located) {
    const { column, line } = mark
    const group = groups[groups.length - 1]
    if (group !== undefined && group.line === line && column - last <= window) group.marks.push(mark)
    else groups.push({ line, marks: [mark] })
    last = column
  }
  return groups
}

/** The window of a group's line, and the display column of each mark in it. */
const drawLine = (index: Index, group: Group, { tabWidth, window }: Layout) => {
  const columns = group.marks.map((mark) => mark.column)
  const from = Math.max(0, numberAt(columns, 0) - window)
  const to = numberAt(columns, columns.length - 1) + window
  const lineStart = numberAt(index.starts, group.line)
  const lineEnd = numberAt(index.ends, group.line)
  const display: Array<number> = []
  let shown = from > 0 ? "…" : ""
  let width = shown.length
  let column = from
  let cutEnd = false
  text.walk(index.encoding, index.input, offsetOf(index, lineStart, from), lineEnd, (cp) => {
    if (column === to) {
      cutEnd = true
      return false
    }
    while (columns[display.length] === column) display.push(width)
    const char = cp === 9 ? " ".repeat(tabWidth - (width % tabWidth)) : cp < 0 ? "�" : text.charOf(cp)
    shown += char
    width += cp === 9 ? char.length : 1
    column++
  })
  while (display.length < columns.length) display.push(width)
  return { shown: cutEnd ? `${shown}…` : shown, display }
}

/** The offset of the code point `count` after `start`. */
const offsetOf = (index: Index, start: number, count: number): number => {
  if (count === 0) return start
  const target = unitsBefore(index, start) + count
  const anchor = lastAtMost(index.totals, target)
  let left = target - numberAt(index.totals, anchor)
  let offset = numberAt(index.anchors, anchor)
  text.walk(index.encoding, index.input, offset, index.input.length, (_, position, weight) => {
    if (left-- === 0) return false
    offset = position + weight
  })
  return offset
}

/** A mark's marker and text, the later lines of which line up with the first. */
const markLines = ({ role, text }: Mark, style: Layout["style"]): Array<string> => {
  const marker = role === "error" ? "^" : "-"
  const [first = "", ...rest] = text.split("\n")
  return [style(role, `${marker} ${first}`), ...rest.map((line) => `  ${style(role, line)}`)]
}

/** The lines of input that `marks` point into, each with its markers below it, rightmost first. */
export const snippet = (index: Index, marks: ReadonlyArray<Mark>, layout: Layout): Array<string> => {
  const { style, window } = layout
  const groups = groupMarks(index, marks, window)
  const pad = String((groups[groups.length - 1]?.line ?? 0) + 1).length
  const margin = style("gutter", `${" ".repeat(pad)} |`)
  const lines: Array<string> = []
  let previous = -1
  for (const group of groups) {
    if (previous >= 0 && group.line > previous + 1) lines.push(style("gutter", `${" ".repeat(pad)} …`))
    previous = group.line
    const { display, shown } = drawLine(index, group, layout)
    lines.push(`${style("gutter", `${String(group.line + 1).padStart(pad)} |`)} ${shown}`)
    for (let difference = group.marks.length - 1; difference >= 0; difference--) {
      const indent = " ".repeat(numberAt(display, difference))
      for (const line of markLines(at(group.marks, difference).mark, style)) lines.push(`${margin} ${indent}${line}`)
    }
  }
  return lines
}

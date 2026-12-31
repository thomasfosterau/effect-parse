/**
 * The standard printer: matching lines (or `-o` matches, or `--vimgrep`
 * records), with paths, line numbers, columns, byte offsets, context,
 * colours, replacements and ripgrep's long-line and binary notices.
 *
 * @since 0.0.0
 */
import * as Predicate from "effect/Predicate"
import type { Match } from "../regex/compile.ts"
import type { Lines, SearchResult, Sink } from "../search/searcher.ts"
import * as Color from "./color.ts"
import type { Output } from "./output.ts"
import type { FileEnd, FileInfo, FilePrinter, Printer, Template, Totals } from "./printer.ts"
import * as Printers from "./printer.ts"
import * as Array from "effect/Array"

import { byteAt } from "../../../../src/internal/array.ts"
/**
 * The standard printer's settings.
 *
 * @since 0.0.0
 */
export interface StandardOptions {
  readonly withFilename: boolean
  readonly heading: boolean
  readonly lineNumber: boolean
  readonly column: boolean
  readonly byteOffset: boolean
  readonly onlyMatching: boolean
  readonly vimgrep: boolean
  readonly replace: Template | undefined
  readonly trim: boolean
  readonly maxColumns: number | undefined
  readonly maxColumnsPreview: boolean
  readonly nullPath: boolean
  readonly contextSeparator: string | undefined
  /** Whether context lines were requested (`-A`, `-B`, `-C`). */
  readonly context: boolean
  readonly fieldMatchSeparator: string
  readonly fieldContextSeparator: string
  readonly colors: ReadonlyMap<Color.ColorTarget, Color.Spec> | undefined
  readonly hyperlink: { readonly format: string; readonly host: string } | undefined
  readonly lineTerminator: number
  readonly invert: boolean
  readonly stats: boolean
  readonly quiet: boolean
  /**
   * Whether the printer writes the separators between files itself. Off
   * when files are printed apart (in parallel) and joined by the caller,
   * which writes {@link separator} between them.
   */
  readonly separateFiles: boolean
}

/**
 * What goes between the output of two files: a blank line under
 * `--heading`; with context, the context separator, unless the second
 * file's output is a binary notice.
 *
 * @since 0.0.0
 */
export const separator = (standardOptions: StandardOptions, separate: boolean): string => {
  if (standardOptions.heading) return "\n"
  return separate && standardOptions.context && standardOptions.contextSeparator !== undefined
    ? `${standardOptions.contextSeparator}\n`
    : ""
}

type LineKind = "matching" | "context"

/** Where a printed line is: its number and, for a match, the column. */
interface Position {
  readonly lineNumber: number
  readonly column: number | undefined
}

const isSpace = (bound: number): boolean => bound === 0x20 || (bound >= 0x09 && bound <= 0x0d)

/**
 * Builds the standard printer.
 *
 * @since 0.0.0
 */
export const standardPrinter = (standardOptions: StandardOptions, out: Output): Printer => {
  let filesPrinted = 0

  const colored = (target: Color.ColorTarget, text: string | Uint8Array) => {
    const spec = standardOptions.colors?.get(target)
    if (spec === undefined) {
      if (Predicate.isString(text)) out.text(text)
      else out.bytes(text)
      return
    }
    out.text(Color.start(spec))
    if (Predicate.isString(text)) out.text(text)
    else out.bytes(text)
    out.text(Color.reset)
  }

  const file = (info: FileInfo): FilePrinter => {
    let started = false
    // The path, encoded once per file: it may be printed on every line.
    const pathBytes = new TextEncoder().encode(info.path)
    const writePath = (line: number, column: number) => {
      if (
        standardOptions.hyperlink !== undefined &&
        standardOptions.colors !== undefined &&
        standardOptions.hyperlink.format !== ""
      ) {
        const url = Color.hyperlink(
          standardOptions.hyperlink.format,
          standardOptions.hyperlink.host,
          info.absolute,
          line,
          column
        )
        out.text(`\x1b]8;;${url}\x1b\\`)
        colored("path", pathBytes)
        out.text("\x1b]8;;\x1b\\")
      } else {
        colored("path", pathBytes)
      }
    }
    let began: FileEnd["began"] = "no"
    const begin = (separate: boolean) => {
      if (started) return
      started = true
      began = separate ? "separate" : "joined"
      if (standardOptions.separateFiles && filesPrinted > 0) out.text(separator(standardOptions, separate))
      if (standardOptions.heading && standardOptions.withFilename) {
        writePath(1, 1)
        out.text(standardOptions.nullPath ? "\0" : "\n")
      }
      filesPrinted++
    }

    const prefix = (sep: string, lineNumber: number, column: number | undefined, offset: number) => {
      if (standardOptions.withFilename && !standardOptions.heading) {
        writePath(lineNumber, column ?? 1)
        out.text(standardOptions.nullPath ? "\0" : sep)
      }
      if (standardOptions.lineNumber) {
        const spec = standardOptions.colors?.get("line")
        if (spec === undefined) out.decimal(lineNumber)
        else colored("line", String(lineNumber))
        out.text(sep)
      }
      if (standardOptions.column && column !== undefined) {
        colored("column", String(column))
        out.text(sep)
      }
      if (standardOptions.byteOffset) {
        out.text(String(offset))
        out.text(sep)
      }
    }

    /** Writes `[start, end)` of a line with each match replaced (`--replace`). */
    const replaced = (
      buffer: Uint8Array,
      start: number,
      end: number,
      matches: ReadonlyArray<Match>,
      template: Template
    ) => {
      let pos = start
      for (const match of matches) {
        if (match.end <= start || match.start >= end) continue
        const largest = Math.max(match.start, start)
        if (largest > pos) out.range(buffer, pos, largest)
        if (match.start >= start)
          colored("match", Printers.expand(template, buffer, match.groups, match.start, match.end))
        pos = Math.min(match.end, end)
      }
      if (pos < end) out.range(buffer, pos, end)
    }

    /** Writes `[start, end)` of a line, colouring the parts inside `matches`. */
    const highlighted = (buffer: Uint8Array, start: number, end: number, matches: ReadonlyArray<Match>) => {
      let pos = start
      for (const match of matches) {
        const largest = Math.max(match.start, start)
        const smallest = Math.min(match.end, end)
        if (smallest <= largest) continue
        if (largest > pos) out.range(buffer, pos, largest)
        colored("match", buffer.subarray(largest, smallest))
        pos = smallest
      }
      if (pos < end) out.range(buffer, pos, end)
    }

    const content = (buffer: Uint8Array, start: number, end: number, matches: ReadonlyArray<Match>) => {
      if (standardOptions.replace !== undefined) replaced(buffer, start, end, matches, standardOptions.replace)
      else if (standardOptions.colors === undefined) out.range(buffer, start, end)
      else highlighted(buffer, start, end, matches)
    }

    /** The printed part of a line: without its terminator, and with `--trim`, without leading whitespace. */
    const body = (buffer: Uint8Array, start: number, end: number): readonly [number, number] => {
      const bodyEnd = end > start && buffer[end - 1] === standardOptions.lineTerminator ? end - 1 : end
      let bodyStart = start
      while (standardOptions.trim && bodyStart < bodyEnd && isSpace(byteAt(buffer, bodyStart))) bodyStart++
      return [bodyStart, bodyEnd]
    }

    /** `-M`: the first `maxColumns` characters and a notice, or the notice alone. */
    const truncated = (
      buffer: Uint8Array,
      start: number,
      end: number,
      matches: ReadonlyArray<Match>,
      kind: LineKind,
      maxColumns: number
    ) => {
      if (!standardOptions.maxColumnsPreview) {
        out.text(kind === "matching" ? "[Omitted long matching line]" : "[Omitted long context line]")
        return
      }
      let cut = start
      for (let chars = 0; cut < end && chars < maxColumns; chars++) {
        cut++
        while (cut < end && (byteAt(buffer, cut) & 0xc0) === 0x80) cut++
      }
      content(buffer, start, cut, matches)
      out.text(" [... omitted end of long line]")
    }

    const line = (
      buffer: Uint8Array,
      start: number,
      end: number,
      at: Position,
      matches: ReadonlyArray<Match>,
      kind: LineKind
    ) => {
      const [bodyStart, bodyEnd] = body(buffer, start, end)
      prefix(
        kind === "matching" ? standardOptions.fieldMatchSeparator : standardOptions.fieldContextSeparator,
        at.lineNumber,
        at.column,
        start
      )
      if (standardOptions.maxColumns !== undefined && bodyEnd - bodyStart > standardOptions.maxColumns) {
        truncated(buffer, bodyStart, bodyEnd, matches, kind, standardOptions.maxColumns)
      } else {
        content(buffer, bodyStart, bodyEnd, matches)
      }
      out.byte(standardOptions.lineTerminator)
      out.endLine()
    }

    const lineStartOf = (buffer: Uint8Array, lines: Lines, offset: number): number => {
      if (offset <= lines.start) return lines.start
      return Math.max(lines.start, buffer.lastIndexOf(standardOptions.lineTerminator, offset - 1) + 1)
    }
    const lineNumberOf = (buffer: Uint8Array, lines: Lines, offset: number): number => {
      let lineNumber = lines.lineNumber
      for (
        let index = buffer.indexOf(standardOptions.lineTerminator, lines.start);
        index >= 0 && index < offset;
        index = buffer.indexOf(standardOptions.lineTerminator, index + 1)
      )
        lineNumber++
      return lineNumber
    }

    /** `-o` and `--vimgrep`: one record per match. */
    const eachMatch = (buffer: Uint8Array, lines: Lines, match: Match) => {
      const ls = lineStartOf(buffer, lines, match.start)
      const at = { lineNumber: lineNumberOf(buffer, lines, match.start), column: match.start - ls + 1 }
      if (standardOptions.vimgrep) {
        const le = buffer.indexOf(standardOptions.lineTerminator, match.start)
        line(buffer, ls, le < 0 ? buffer.length : le + 1, at, [match], "matching")
        return
      }
      prefix(standardOptions.fieldMatchSeparator, at.lineNumber, at.column, match.start)
      colored(
        "match",
        standardOptions.replace === undefined
          ? buffer.subarray(match.start, match.end)
          : Printers.expand(standardOptions.replace, buffer, match.groups, match.start, match.end)
      )
      out.byte(standardOptions.lineTerminator)
      out.endLine()
    }

    /** The column of a line's first match, 1-based; 1 for an inverted match. */
    const columnOf = (matches: ReadonlyArray<Match>, start: number, end: number): number | undefined => {
      if (Array.isReadonlyArrayEmpty(matches)) return 1
      const first =
        matches.find((match) => match.end > start && match.start < end) ??
        matches.find((match) => match.start === start)
      return first === undefined ? undefined : Math.max(first.start, start) - start + 1
    }

    const matchedLines = (buffer: Uint8Array, lines: Lines, matches: ReadonlyArray<Match>) => {
      let lineNumber = lines.lineNumber
      for (let step = lines.start; step < lines.end; lineNumber++) {
        const found = buffer.indexOf(standardOptions.lineTerminator, step)
        const end = found < 0 || found >= lines.end ? lines.end : found + 1
        const column = standardOptions.column ? columnOf(matches, step, end) : undefined
        line(buffer, step, end, { lineNumber, column }, matches, "matching")
        step = end
      }
    }

    const sink: Sink = {
      matched: (buffer, lines, matches) => {
        if (standardOptions.quiet) return
        begin(true)
        if (!standardOptions.onlyMatching && !standardOptions.vimgrep) {
          matchedLines(buffer, lines, matches)
          return
        }
        for (const match of matches) eachMatch(buffer, lines, match)
        if (Array.isReadonlyArrayEmpty(matches))
          line(buffer, lines.start, lines.end, { lineNumber: lines.lineNumber, column: undefined }, [], "matching")
      },
      context: (buffer, lines, _kind) => {
        if (standardOptions.quiet) return
        begin(true)
        line(buffer, lines.start, lines.end, { lineNumber: lines.lineNumber, column: undefined }, [], "context")
      },
      contextBreak: () => {
        if (standardOptions.quiet || standardOptions.contextSeparator === undefined) return
        out.text(`${standardOptions.contextSeparator}\n`)
      }
    }

    return {
      sink,
      end: (result: SearchResult) => {
        const matched = result.matchedLines > 0
        if (standardOptions.quiet) return Printers.ended(matched)
        if (result.binaryMatched) {
          begin(false)
          if (standardOptions.withFilename && !standardOptions.heading) {
            writePath(1, 1)
            out.text(": ")
          }
          out.text(`binary file matches (found "\\0" byte around offset ${result.binaryOffset ?? 0})\n`)
        } else if (result.stoppedAtBinary) {
          if (standardOptions.withFilename && !standardOptions.heading) {
            writePath(1, 1)
            out.text(": ")
          }
          out.text(
            `WARNING: stopped searching binary file after match (found "\\0" byte around offset ${result.binaryOffset ?? 0})\n`
          )
        }
        return { matched, printed: 0, began }
      }
    }
  }

  return {
    // vimgrep and hyperlinks need them even when they are not printed.
    lineNumbers: standardOptions.lineNumber || standardOptions.vimgrep || standardOptions.hyperlink !== undefined,
    countsOnly: false,
    allMatches:
      standardOptions.onlyMatching ||
      standardOptions.vimgrep ||
      standardOptions.colors !== undefined ||
      standardOptions.replace !== undefined ||
      standardOptions.column ||
      standardOptions.stats,
    file,
    finish: (totals: Totals) => {
      if (standardOptions.stats) {
        totals.bytesPrinted = out.written
        out.text(Printers.statsText(totals))
      }
    }
  }
}

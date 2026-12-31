/**
 * The summary printers: `-c`, `--count-matches`, `-l` and
 * `--files-without-match`.
 *
 * @since 0.0.0
 */
import type { OutputMode } from "../cli/args.ts"
import type { SearchResult } from "../search/searcher.ts"
import * as Color from "./color.ts"
import type { Output } from "./output.ts"
import type { FileInfo, Printer, Totals } from "./printer.ts"
import * as Printers from "./printer.ts"

/**
 * The summary printers' settings.
 *
 * @since 0.0.0
 */
export interface SummaryOptions {
  readonly mode: Exclude<OutputMode, "standard" | "json">
  readonly withFilename: boolean
  readonly includeZero: boolean
  readonly nullPath: boolean
  readonly fieldMatchSeparator: string
  readonly colors: ReadonlyMap<Color.ColorTarget, Color.Spec> | undefined
  readonly invert: boolean
  readonly quiet: boolean
  readonly stats: boolean
  readonly lineTerminator: string
}

const noop = () => {}

/**
 * Builds a summary printer.
 *
 * @since 0.0.0
 */
export const summaryPrinter = (summaryOptions: SummaryOptions, out: Output): Printer => {
  const path = (info: FileInfo) => {
    const spec = summaryOptions.colors?.get("path")
    if (spec === undefined) out.text(info.path)
    else out.text(Color.start(spec) + info.path + Color.reset)
  }
  const pathLine = (info: FileInfo) => {
    path(info)
    out.text(summaryOptions.nullPath ? "\0" : summaryOptions.lineTerminator)
    out.endLine()
  }
  /** `-c` / `--count-matches`: `path:count`. */
  const count = (info: FileInfo, result: SearchResult) => {
    // ripgrep prints no count for an implicit file it stopped searching at binary data.
    if (result.stoppedAtBinary) return
    const matchedLines = summaryOptions.mode === "count" || summaryOptions.invert ? result.matchedLines : result.matches
    if (matchedLines === 0 && !summaryOptions.includeZero) return
    if (summaryOptions.withFilename) {
      path(info)
      out.text(summaryOptions.nullPath ? "\0" : summaryOptions.fieldMatchSeparator)
    }
    out.text(`${matchedLines}${summaryOptions.lineTerminator}`)
    out.endLine()
  }
  const end = (info: FileInfo, result: SearchResult): boolean => {
    const matched = result.matchedLines > 0 || result.binaryMatched
    if (summaryOptions.mode === "filesWithoutMatch") {
      const printed = !matched && !result.binaryQuit
      if (printed && !summaryOptions.quiet) pathLine(info)
      return printed
    }
    if (summaryOptions.quiet) return matched
    if (summaryOptions.mode === "filesWithMatches") {
      if (matched) pathLine(info)
    } else {
      count(info, result)
    }
    return matched
  }
  return {
    countsOnly: summaryOptions.mode !== "countMatches" && !summaryOptions.stats,
    allMatches: summaryOptions.mode === "countMatches" || summaryOptions.stats,
    lineNumbers: false,
    file: (info) => ({
      sink: { matched: noop, context: noop, contextBreak: noop },
      end: (result: SearchResult) => Printers.ended(end(info, result))
    }),
    finish: (totals: Totals) => {
      if (summaryOptions.stats) {
        totals.bytesPrinted = out.written
        out.text(Printers.statsText(totals))
      }
    }
  }
}

/**
 * The searcher: finds the matching lines of one buffer and reports them,
 * with their context, to a {@link Sink}.
 *
 * The whole buffer is searched at once, as ripgrep does: the matcher finds
 * the next match anywhere after the cursor, and the lines it touches are
 * reported as one group. Outside multiline mode the line terminator is
 * removed from every class, so a match never crosses a line.
 *
 * @since 0.0.0
 */
import { Buffer } from "node:buffer"
import { Input } from "@thomasfosterau/effect-parse"
import type { Match, Matcher } from "../regex/compile.ts"
import * as Array from "effect/Array"

/**
 * How binary files (those containing a NUL byte) are handled: ripgrep stops
 * searching implicit files at the first NUL (`quit`), searches explicit ones
 * but prints a notice instead of lines (`convert`), and with `-a` treats
 * every file as text (`none`).
 *
 * @since 0.0.0
 */
export type BinaryMode = "quit" | "convert" | "none"

/**
 * The searcher's settings.
 *
 * @since 0.0.0
 */
export interface SearchOptions {
  readonly matcher: Matcher
  readonly lineTerminator: number
  readonly invert: boolean
  readonly maxCount: number | undefined
  readonly before: number
  readonly after: number
  readonly passthru: boolean
  readonly stopOnNonmatch: boolean
  /** Whether the sink reads nothing but the counts of matching lines (`-c`, `-l`, `-q`): see `Matcher.countLines`. */
  readonly countsOnly: boolean
  /** Whether the sink needs every match in a line (colors, `-o`, `--json`, ...), not just the first. */
  readonly allMatches: boolean
  /** Whether matches may span lines (`-U`). */
  readonly multiline: boolean
  readonly binary: BinaryMode
  /** Whether the sink reads line numbers (counting them costs a pass over the lines). */
  readonly lineNumbers: boolean
  /**
   * Whether binary detection may wait for a match: when a file has none,
   * whether it is binary changes nothing printed (it does for `-v`,
   * `--passthru`, `--files-without-match`, `--stats` and `--json`). Spares a
   * scan of every file without a match for NUL bytes.
   */
  readonly lazyBinary: boolean
}

/**
 * A run of whole lines `[start, end)` (`end` includes the terminator).
 *
 * @since 0.0.0
 */
export interface Lines {
  readonly start: number
  readonly end: number
  /** The 1-based number of the first line. */
  readonly lineNumber: number
}

/**
 * Receives what the searcher finds.
 *
 * @since 0.0.0
 */
export interface Sink {
  /** Matching lines and the matches in them (empty for inverted matches). */
  readonly matched: (buffer: Uint8Array, lines: Lines, matches: ReadonlyArray<Match>) => void
  /** A context line. */
  readonly context: (buffer: Uint8Array, lines: Lines, kind: "before" | "after" | "other") => void
  /** A gap between non-adjacent context groups. */
  readonly contextBreak: () => void
}

/**
 * What a search found.
 *
 * @since 0.0.0
 */
export interface SearchResult {
  /** How many bytes were searched (less than the buffer when binary data stopped the search). */
  readonly bytesSearched: number
  readonly matchedLines: number
  readonly matches: number
  /** The offset of the first NUL byte, when the file was found to be binary. */
  readonly binaryOffset: number | undefined
  /** `quit` mode: whether the search stopped at binary data after printing matches. */
  readonly stoppedAtBinary: boolean
  /** `quit` mode: the file holds binary data, so (part of) it was not searched. */
  readonly binaryQuit: boolean
  /** `convert` mode: binary data was found before any output, so lines were withheld. */
  readonly binaryMatched: boolean
}

/** ripgrep's read buffer: binary detection happens a buffer at a time. */
const BUFFER = 64 * 1024

/** Counts line terminators incrementally, for monotonically increasing offsets. */
class LineCounter {
  private pos = 0
  private line = 1
  private readonly buffer: Uint8Array
  private readonly terminator: number
  constructor(buffer: Uint8Array, terminator: number) {
    this.buffer = buffer
    this.terminator = terminator
  }
  at(offset: number): number {
    const buffer = this.buffer
    const terminator = this.terminator
    if (offset < this.pos) {
      this.pos = 0
      this.line = 1
    }
    let found = buffer.indexOf(terminator, this.pos)
    while (found >= 0 && found < offset) {
      this.line++
      found = buffer.indexOf(terminator, found + 1)
    }
    this.pos = offset
    return this.line
  }
}

const lineEnd = (bytes: Uint8Array, time: number, pos: number, limit: number): number => {
  const found = bytes.indexOf(time, pos)
  return found < 0 || found >= limit ? limit : found + 1
}

const lineStart = (bytes: Uint8Array, time: number, pos: number): number =>
  pos === 0 ? 0 : bytes.lastIndexOf(time, pos - 1) + 1

/** A run of lines to report as a hit, with the matches in it. */
interface Hit {
  readonly start: number
  readonly end: number
  readonly matches: ReadonlyArray<Match>
}

/** Where binary detection stops a search, and the offset of the first NUL byte. */
interface BinaryLimit {
  readonly limit: number
  readonly nul: number | undefined
}

/** Where binary detection stops a search, and where the first NUL byte is. */
const binaryLimit = (buffer: Uint8Array, options: SearchOptions): BinaryLimit => {
  const nul = options.binary === "none" ? -1 : buffer.indexOf(0)
  if (nul < 0) return { limit: buffer.length, nul: undefined }
  const limit =
    options.binary === "quit"
      ? lineStart(buffer, options.lineTerminator, Math.floor(nul / BUFFER) * BUFFER)
      : buffer.length
  return { limit, nul }
}

/** One search of one buffer. */
class Search {
  private readonly buffer: Uint8Array
  private readonly options: SearchOptions
  private readonly sink: Sink
  private readonly t: number
  private readonly limit: number
  /** The end of the last line: a match at the very end of a buffer that ends with a terminator lies on no line. */
  private readonly lastLineEnd: number
  private readonly state: Input.State<Uint8Array>
  private readonly counter: LineCounter
  private readonly contextual: boolean
  /** The matcher's line search, when the sink needs only the lines (see `Matcher.findLine`). */
  private readonly findLine: ((state: Input.State<Uint8Array>, from: number) => Match | undefined) | undefined

  // The match iteration.
  private pending: Match | undefined = undefined
  private searchFrom = 0
  private exhausted = false
  // Inverted search reports the lines between groups instead.
  private invertCursor = 0
  private invertGroup: Hit | undefined | null = null
  // What has been reported.
  private printedAny = false
  private lastEmittedEnd = -1

  constructor(buffer: Uint8Array, options: SearchOptions, sink: Sink, limit: number) {
    this.buffer = buffer
    this.options = options
    this.sink = sink
    this.t = options.lineTerminator
    this.limit = limit
    this.lastLineEnd = limit > 0 && buffer[limit - 1] === this.t ? limit - 1 : limit
    this.state = new Input.State(buffer)
    this.counter = new LineCounter(buffer, this.t)
    this.contextual = options.before > 0 || options.after > 0
    this.findLine = options.allMatches || options.multiline ? undefined : options.matcher.findLine
  }

  private lines(start: number, end: number): Lines {
    return { start, end, lineNumber: this.options.lineNumbers ? this.counter.at(start) : 0 }
  }

  private lineEnd(pos: number): number {
    return lineEnd(this.buffer, this.t, pos, this.limit)
  }

  /** The next match starting at or after `from` on a line within the limit. */
  find(from: number): Match | undefined {
    if (from > this.lastLineEnd) return undefined
    const line =
      this.findLine === undefined ? this.options.matcher.find(this.state, from) : this.findLine(this.state, from)
    if (line === undefined) return undefined
    // A match must start on a line: before the limit, or at the end of a
    // last line that has no terminator.
    const { lastLineEnd, limit } = this
    return line.start < limit || (line.start === limit && limit > 0 && lastLineEnd === limit) ? line : undefined
  }

  /**
   * The match after `match`, with the regex crate's iteration rules: the search
   * resumes where `match` ended, an empty match right after a non-empty one is
   * skipped, and after an empty match the search moves on one byte.
   */
  findAfter(match: Match): Match | undefined {
    if (match.end === match.start) return this.find(match.end + 1)
    const findResult = this.find(match.end)
    return findResult !== undefined && findResult.start === match.end && findResult.end === findResult.start
      ? this.find(match.end + 1)
      : findResult
  }

  /** The next group of lines touched by matches, with the matches. */
  nextGroup(): Hit | undefined {
    const first = this.pending ?? (this.exhausted ? undefined : this.find(this.searchFrom))
    this.pending = undefined
    if (first === undefined) {
      this.exhausted = true
      return undefined
    }
    const matches = [first]
    const start = this.lineStartOf(first.start)
    const end = this.extendGroup(first, matches)
    this.searchFrom = end
    // A group that reaches the last line leaves nothing to search after it.
    if (end >= this.limit && this.pending === undefined) this.exhausted = true
    return { start, end, matches }
  }

  /**
   * The start of the line holding `offset`. The search resumes at a line
   * start (the last group's end), so when no terminator lies between there
   * and `offset`, that is it: one forward search instead of a backward one.
   */
  private lineStartOf(offset: number): number {
    const from = this.searchFrom
    if (from <= offset) {
      const nl = this.buffer.indexOf(this.t, from)
      if (nl < 0 || nl >= offset) return from
    }
    return lineStart(this.buffer, this.t, offset)
  }

  /**
   * Collects the further matches in the group that `first` starts (only
   * when the sink needs them, or in multiline mode, where a later match may
   * extend the group), and returns where the group ends.
   */
  private extendGroup(first: Match, matches: Array<Match>): number {
    let end = this.lineEnd(Math.max(first.start, first.end - 1))
    if (!this.options.allMatches && !this.options.multiline) return end
    for (let after = this.findAfter(first); ; after = this.findAfter(after)) {
      if (after === undefined) {
        this.exhausted = true
        return end
      }
      // A further match must start inside the group's lines; one at the very
      // end of an unterminated last line belongs to that line.
      if (after.start >= end) {
        if (after.start >= this.limit) this.exhausted = true
        else this.pending = after
        return end
      }
      if (this.options.allMatches) matches.push(after)
      if (after.end > end) end = this.lineEnd(after.end - 1)
    }
  }

  /** The next line that does not match (`-v`). */
  nextInverted(): Hit | undefined {
    while (this.invertCursor < this.limit) {
      if (this.invertGroup === null) this.invertGroup = this.nextGroup()
      if (this.invertGroup === undefined || this.invertCursor < this.invertGroup.start) {
        const end = this.lineEnd(this.invertCursor)
        const hit = { start: this.invertCursor, end, matches: [] }
        this.invertCursor = end
        return hit
      }
      this.invertCursor = this.invertGroup.end
      this.invertGroup = null
    }
    return undefined
  }

  /** A `--` between groups that are not adjacent. */
  private separate(start: number): void {
    if (this.contextual && this.printedAny && this.lastEmittedEnd >= 0 && start > this.lastEmittedEnd) {
      this.sink.contextBreak()
    }
  }

  private emitContext(start: number, end: number, kind: "before" | "after" | "other"): void {
    for (let step = start; step < end;) {
      const lineEndValue = this.lineEnd(step)
      this.separate(step)
      this.sink.context(this.buffer, this.lines(step, lineEndValue), kind)
      this.lastEmittedEnd = lineEndValue
      this.printedAny = true
      step = lineEndValue
    }
  }

  emitHit(hit: Hit, withheld: boolean): void {
    this.separate(hit.start)
    if (!withheld) this.sink.matched(this.buffer, this.lines(hit.start, hit.end), hit.matches)
    this.printedAny = true
    this.lastEmittedEnd = hit.end
  }

  /** The lines `[from, to)` between hits: after-context, then before-context. */
  gap(from: number, to: number, hadHit: boolean): void {
    if (from >= to) return
    if (this.options.passthru) {
      this.emitContext(from, to, "other")
      return
    }
    let afterEnd = from
    if (hadHit) {
      for (let count = 0; count < this.options.after && afterEnd < to; count++) afterEnd = this.lineEnd(afterEnd)
      this.emitContext(from, afterEnd, "after")
    }
    let beforeStart = to
    for (let count = 0; count < this.options.before && beforeStart > afterEnd; count++) {
      beforeStart = lineStart(this.buffer, this.t, beforeStart - 1)
    }
    this.emitContext(beforeStart, to, "before")
  }

  /**
   * The after-context once `--max-count` is reached: ripgrep still shows
   * the lines that match there as matches, without counting them.
   */
  trailing(from: number): void {
    let currentFrom = from
    for (let count = 0; count < this.options.after && currentFrom < this.limit; count++) {
      const lineEndValue = this.lineEnd(currentFrom)
      const matches: Array<Match> = []
      for (
        let match = this.find(currentFrom);
        match !== undefined && match.start < lineEndValue;
        match = this.findAfter(match)
      )
        matches.push(match)
      if (Array.isReadonlyArrayNonEmpty(matches) !== this.options.invert) {
        this.sink.matched(this.buffer, this.lines(currentFrom, lineEndValue), this.options.invert ? [] : matches)
      } else {
        this.sink.context(this.buffer, this.lines(currentFrom, lineEndValue), "after")
      }
      currentFrom = lineEndValue
    }
  }

  /** The context after the last hit. */
  finish(cursor: number, hits: number): void {
    const { after, maxCount, passthru } = this.options
    if (passthru) this.gap(cursor, this.limit, hits > 0)
    else if (hits > 0 && after > 0 && hits === maxCount) this.trailing(cursor)
    else if (hits > 0 && after > 0)
      this.gap(cursor, afterContextEnd(this.buffer, this.t, cursor, this.limit, after), true)
  }
}

/**
 * Searches `buffer`, reporting to `sink`.
 *
 * @example
 * ```ts
 * import * as Searcher from "./searcher.ts"
 * ```
 *
 * @since 0.0.0
 */
export const search = (input: Uint8Array, options: SearchOptions, sink: Sink): SearchResult => {
  // As a Buffer (a view, no copy): its indexOf, which finds every line end
  // and NUL byte, is a native memchr; a plain Uint8Array's is not.
  const buffer = Buffer.isBuffer(input) ? input : Buffer.from(input.buffer, input.byteOffset, input.byteLength)
  // One literal is ruled out fastest by V8's native search; otherwise, where the counts are all the sink
  // reads, they come first, and a file with no matching line needs no binary detection
  const lazy = options.lazyBinary && options.binary !== "none"
  const single = options.matcher.cost === "literal"
  if (lazy && single && !anyMatch(buffer, options)) return noMatch(buffer.length)
  const whole = countLines(buffer, options, buffer.length)
  if (lazy && !single && (whole === undefined ? !anyMatch(buffer, options) : whole.hits === 0)) {
    return noMatch(buffer.length)
  }
  const { limit, nul } = binaryLimit(buffer, options)
  const withheld = options.binary === "convert" && nul !== undefined && nul < BUFFER
  const counted = limit === buffer.length ? whole : countLines(buffer, options, limit)
  const { hits, matchedLines, matches } = counted ?? report(new Search(buffer, options, sink, limit), options, withheld)
  const quit = options.binary === "quit" && nul !== undefined
  return {
    bytesSearched: limit,
    matchedLines,
    matches,
    binaryOffset: nul,
    stoppedAtBinary: quit && hits > 0,
    binaryQuit: quit,
    binaryMatched: withheld && hits > 0
  }
}

/** Whether the buffer holds any match (for {@link SearchOptions.lazyBinary}). */
const anyMatch = (buffer: Uint8Array, options: SearchOptions): boolean => {
  const line = options.multiline ? undefined : options.matcher.findLine
  return (line ?? options.matcher.find)(new Input.State(buffer), 0) !== undefined
}

/** How many hits, matching lines and matches a search reported. */
interface Counts {
  readonly hits: number
  readonly matchedLines: number
  readonly matches: number
}

/** Reports every hit, with its context, up to `--max-count`; returns the counts. */
const report = (run: Search, options: SearchOptions, withheld: boolean): Counts => {
  const next = options.invert ? () => run.nextInverted() : () => run.nextGroup()
  let matchedLines = 0
  let matches = 0
  let cursor = 0
  let hits = 0
  const more = () => (hits === options.maxCount ? undefined : next())
  for (let hit = more(); hit !== undefined; hit = more()) {
    if (options.stopOnNonmatch && hits > 0 && hit.start !== cursor) break
    run.gap(cursor, hit.start, hits > 0)
    run.emitHit(hit, withheld)
    hits++
    // In multiline mode ripgrep counts each match group as one matching line.
    // A hit is one line outside multiline mode; in it, ripgrep counts a match
    // group as one line.
    matchedLines++
    matches += options.invert ? 0 : hit.matches.length
    cursor = hit.end
  }
  run.finish(cursor, hits)
  return { hits, matchedLines, matches }
}

/**
 * The counts, without visiting the lines, when the sink needs nothing else
 * and the matcher can count them (a set of literals): the matching lines
 * in `[0, limit)`, or the others with `-v`, up to `--max-count`.
 */
const countLines = (buffer: Uint8Array, options: SearchOptions, limit: number): Counts | undefined => {
  const count = options.matcher.countLines
  if (!options.countsOnly || options.multiline || options.stopOnNonmatch || count === undefined) return undefined
  const counted = count(limit === buffer.length ? buffer : buffer.subarray(0, limit))
  if (counted === undefined) return undefined
  const smallest = Math.min(
    options.invert ? counted.lines - counted.matched : counted.matched,
    options.maxCount ?? Infinity
  )
  return { hits: smallest, matchedLines: smallest, matches: options.invert ? 0 : smallest }
}

/** The result for a file without a match, binary or not. */
const noMatch = (bytes: number): SearchResult => ({
  bytesSearched: bytes,
  matchedLines: 0,
  matches: 0,
  binaryOffset: undefined,
  stoppedAtBinary: false,
  binaryQuit: false,
  binaryMatched: false
})

const afterContextEnd = (bytes: Uint8Array, time: number, from: number, limit: number, count: number): number => {
  let end = from
  for (let index = 0; index < count && end < limit; index++) end = lineEnd(bytes, time, end, limit)
  return end
}

import { lastAtMost, numberAt } from "../array.js"

/** A leaf block's text, and where in the input it came from. */
export interface Source {
  readonly text: string
  /** The offsets in `text` at which a stretch of the input starts, ascending from 0. */
  readonly starts: ReadonlyArray<number>
  /** Where in the input each stretch starts. */
  readonly offsets: ReadonlyArray<number>
}

/** Where in the input the character at `offset` in the text came from. */
export const offsetIn = (source: Source, offset: number): number => {
  const i = lastAtMost(source.starts, offset)
  return numberAt(source.offsets, i) + offset - numberAt(source.starts, i)
}

/** `source` without its first `count` characters. */
export const sliceSource = (source: Source, count: number): Source => {
  if (count === 0) return source
  const { offsets, starts, text } = source
  const i = lastAtMost(starts, count)
  return {
    text: text.slice(count),
    starts: [0, ...starts.slice(i + 1).map((start) => start - count)],
    offsets: [offsetIn(source, count), ...offsets.slice(i + 1)]
  }
}

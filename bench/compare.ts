/** What `regressions.bench.ts` concludes from the times of two commits. */
import * as Array from "effect/Array"
import * as Option from "effect/Option"
import * as Order from "effect/Order"

/** One process on each commit, run back to back: each case's best time in milliseconds. */
export interface Pair {
  readonly base: Readonly<Record<string, number>>
  readonly head: Readonly<Record<string, number>>
}

export interface Row {
  readonly name: string
  /** The median time on each commit, in milliseconds. */
  readonly base: number
  readonly head: number
  /** The median over the pairs of head's time over base's. */
  readonly ratio: number
}

export const median = (values: ReadonlyArray<number>): number => {
  const sorted = Array.sort(values, Order.Number)
  const at = (index: number) => Option.getOrElse(Array.get(sorted, index), () => NaN)
  const middle = sorted.length >> 1
  return sorted.length % 2 === 1 ? at(middle) : (at(middle - 1) + at(middle)) / 2
}

/**
 * Compares the cases that ran on both commits in every pair. The ratio is
 * taken within each pair, so that a machine that slows down between pairs
 * slows both sides of it.
 */
export const compare = (pairs: ReadonlyArray<Pair>): ReadonlyArray<Row> =>
  Object.keys(pairs[0]?.head ?? {}).flatMap((name) => {
    const times = pairs.flatMap(({ base, head }) => {
      const baseEntry = base[name]
      const headEntry = head[name]
      return baseEntry === undefined || headEntry === undefined ? [] : [{ base: baseEntry, head: headEntry }]
    })
    if (times.length < pairs.length) return []
    return [
      {
        name,
        base: median(times.map((time) => time.base)),
        head: median(times.map((time) => time.head)),
        ratio: median(times.map((time) => time.head / time.base))
      }
    ]
  })

/** The names of the cases whose ratio is above `1 + threshold`. */
export const slower = (pairs: ReadonlyArray<Pair>, threshold: number): ReadonlyArray<string> =>
  compare(pairs)
    .filter((row) => row.ratio > 1 + threshold)
    .map((row) => row.name)

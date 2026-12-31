/**
 * What the benchmarks share: the records of the benchmark document, and the
 * timing loop.
 */

/** The records of the benchmark document: keys, short and non-ASCII strings, numbers and nesting. */
export const records = (count: number) =>
  Array.from({ length: count }, (_, index) => ({
    id: index,
    name: `item ${index}`,
    label: `élément nº${index} — 項目 😀`,
    tags: ["a", "b", "c"],
    price: index * 1.25,
    active: index % 2 === 0,
    nested: { x: index, y: [1, 2, 3], z: null }
  }))

/**
 * Runs every case `rounds` times, interleaved with the others, and returns
 * each case's best time in milliseconds: the least noisy estimate on a busy
 * machine.
 */
export const bestOf = <A, C extends { readonly run: () => A }>(
  cases: ReadonlyArray<C>,
  rounds: number
): Map<C, number> => {
  const best = new Map<C, number>(cases.map((value) => [value, Infinity]))
  for (let round = 0; round < rounds; round++) {
    for (const value of cases) {
      const start = performance.now()
      value.run()
      const ms = performance.now() - start
      if (ms < (best.get(value) ?? Infinity)) best.set(value, ms)
    }
  }
  return best
}

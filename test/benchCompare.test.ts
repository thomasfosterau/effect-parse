import { describe, expect, it } from "@effect/vitest"
import { compare, slower, type Pair } from "../bench/compare.js"

const pair = (base: Pair["base"], head: Pair["head"]): Pair => ({ base, head })

describe("bench/compare", () => {
  it("takes the ratio within each pair, so a slower machine for one pair doesn't count", () => {
    const pairs = [pair({ a: 10 }, { a: 10 }), pair({ a: 20 }, { a: 20 }), pair({ a: 10 }, { a: 11 })]
    expect(compare(pairs)).toEqual([{ name: "a", base: 10, head: 11, ratio: 1 }])
  })

  it("averages the middle two of an even number of pairs", () => {
    const pairs = [1, 2, 3, 10].map((head) => pair({ a: 1 }, { a: head }))
    expect(compare(pairs)[0]?.ratio).toBe(2.5)
  })

  it("ignores one outlying pair, and reports only cases past the threshold", () => {
    const pairs = [
      pair({ steady: 10, slow: 10 }, { steady: 30, slow: 12 }),
      pair({ steady: 10, slow: 10 }, { steady: 10, slow: 12 }),
      pair({ steady: 10, slow: 10 }, { steady: 10, slow: 11 })
    ]
    expect(slower(pairs, 0.1)).toEqual(["slow"])
    expect(slower(pairs, 0.25)).toEqual([])
  })

  it("leaves out a case the base commit can't run", () => {
    const pairs = [pair({ a: 1 }, { a: 1, added: 5 })]
    expect(compare(pairs).map((row) => row.name)).toEqual(["a"])
  })
})

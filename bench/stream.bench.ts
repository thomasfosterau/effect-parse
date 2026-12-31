/**
 * Parsing a JSON response body as it downloads, against waiting for the
 * download and then parsing.
 *
 * The body is a `ReadableStream` that delivers a document in 64 KiB chunks
 * at a simulated bandwidth. Each case reports the time from the start of the
 * download to the parsed value, and how long after the last byte the value
 * was ready.
 *
 * - `Response.json()`: the native path, which waits for the whole body, then
 *   decodes and parses it
 * - `arrayBuffer()` + compiled `Text.utf8`: waits, then parses the bytes
 * - `ParserStream.parseResponse`: parses the bytes as they arrive, with the
 *   compiled and with the interpreted parser
 *
 * Run with `pnpm build && pnpm bench:stream`.
 */
import * as Effect from "effect/Effect"
import { Compiler, Parser, ParserStream, Text } from "@thomasfosterau/effect-parse"
import type { Json } from "../examples/json.ts"
import { jsonGrammar } from "../examples/json-text.ts"
import { records } from "./shared.ts"

const doc = JSON.stringify(records(12000))
const bytes = new TextEncoder().encode(doc)
const chunkSize = 64 * 1024

const interpretedJson = jsonGrammar(Text.utf8)
const compiledJson = Compiler.jit(jsonGrammar(Text.utf8))

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * A body delivering `bytes` at `mbPerSecond` (all at once if `Infinity`).
 * Like a network connection, it delivers on its own schedule and the stream
 * buffers what the reader has not taken yet.
 */
const body = (mbPerSecond: number) => {
  const start = performance.now()
  let last = 0
  const stream = new ReadableStream<Uint8Array>(
    {
      start: async (controller) => {
        for (let offset = 0; offset < bytes.length; offset += chunkSize) {
          const end = Math.min(bytes.length, offset + chunkSize)
          if (mbPerSecond !== Infinity) {
            const wait = start + (end / 1e6 / mbPerSecond) * 1000 - performance.now()
            if (wait > 0) await sleep(wait)
          }
          // A copy, as a network stream would deliver
          controller.enqueue(bytes.slice(offset, end))
        }
        last = performance.now()
        controller.close()
      }
    },
    { highWaterMark: Infinity }
  )
  return { stream, start, lastByte: () => last }
}

const cases: ReadonlyArray<readonly [string, (response: Response) => Promise<Json>]> = [
  ["Response.json()", (response) => response.json()],
  [
    "arrayBuffer() + compiled Text.utf8",
    async (response) => Parser.parseSync(compiledJson, await response.arrayBuffer())
  ],
  ["parseResponse, compiled", (response) => Effect.runPromise(ParserStream.parseResponse(response, compiledJson))],
  ["parseResponse, interpreted", (response) => Effect.runPromise(ParserStream.parseResponse(response, interpretedJson))]
]

const expected = JSON.stringify(JSON.parse(doc))
console.log(
  `document: ${(bytes.length / 1e6).toFixed(2)} MB of UTF-8 JSON, ${chunkSize / 1024} KiB chunks; best of 5 runs\n`
)
for (const bandwidth of [10, 25, 100, Infinity]) {
  console.log(bandwidth === Infinity ? "in memory (no throttling)" : `${bandwidth} MB/s (${bandwidth * 8} Mbit/s)`)
  for (const [name, run] of cases) {
    let bestTotal = Infinity
    let bestAfter = Infinity
    for (let index = 0; index < 5; index++) {
      const bodyResult = body(bandwidth)
      const value = await run(new Response(bodyResult.stream))
      const end = performance.now()
      // Let the body finish delivering before the next run
      while (bodyResult.lastByte() === 0) await sleep(1)
      if (index === 0 && JSON.stringify(value) !== expected) throw new Error(`${name}: wrong result`)
      bestTotal = Math.min(bestTotal, end - bodyResult.start)
      bestAfter = Math.min(bestAfter, Math.max(0, end - bodyResult.lastByte()))
    }
    console.log(
      `  ${name.padEnd(36)} ${bestTotal.toFixed(1).padStart(7)} ms total  ${bestAfter.toFixed(1).padStart(6)} ms after the last byte`
    )
  }
  console.log()
}

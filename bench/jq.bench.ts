/**
 * The `jq` example (`examples/jq.ts`, behind `examples/jq-cli.ts`) raced
 * against the real `jq` on a generated document of about 37 MB.
 *
 * For each filter it reports:
 *
 * - `jq`: the real jq's wall-clock time, process start included (a few
 *   milliseconds for a native binary).
 * - `cli`: the example CLI's wall-clock time: Node's start, loading Effect
 *   and `effect/cli`, reading, running and writing.
 * - `core`: the same CLI run's own `--timings`, read + run + write, with
 *   the parser compiled and run once, cold, as a CLI runs it: the
 *   comparison without the CLI's overhead.
 * - `warm`: `Jq.run` in this process, best of several runs, once the
 *   parser is compiled and V8 has optimised it.
 *
 * Every CLI run's output is compared with jq's. Each case runs a few
 * times, and the best time is reported. Needs `jq` on the PATH.
 *
 * Run with `vp run bench:jq`. `JQ_BENCH_ITEMS` sets the document's size
 * (default 100000 items), `JQ_BENCH_BACKENDS` the backends (default
 * `jit,wasm,closure,interpreted`), `JQ_BENCH_RUNS` the runs per case.
 */
import { execFileSync, spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import * as Jq from "../examples/jq.ts"

const items = Number(process.env.JQ_BENCH_ITEMS ?? 100_000)
const runs = Number(process.env.JQ_BENCH_RUNS ?? 3)
const allBackends: ReadonlyArray<Jq.Backend> = ["jit", "wasm", "closure", "interpreted"]
const isBackend = (name: string): name is Jq.Backend => allBackends.some((allBackend) => allBackend === name)
const backends = (process.env.JQ_BENCH_BACKENDS ?? allBackends.join(",")).split(",").filter(isBackend)

try {
  execFileSync("jq", ["--version"])
} catch {
  console.error("jq is not on the PATH: install it to run this benchmark")
  process.exit(1)
}

const dir = mkdtempSync(join(tmpdir(), "jq-bench-"))
const file = join(dir, "data.json")
writeFileSync(
  file,
  JSON.stringify(
    Array.from({ length: items }, (_, index) => ({
      id: index,
      name: `item ${index}`,
      label: `élément nº${index} — 項目 😀`,
      tags: ["a", "b", "c"].slice(0, (index % 3) + 1),
      price: index * 1.25,
      active: index % 2 === 0,
      nested: { x: index, y: [1, 2, 3], z: null },
      desc: 'Lorem ipsum dolor sit amet, "quoted" \\ text\n'
    })),
    null,
    2
  )
)
const bytes = readFileSync(file)
console.log(
  `jq ${execFileSync("jq", ["--version"]).toString().trim()}, ${(bytes.length / 1e6).toFixed(1)} MB, best of ${runs}\n`
)

const cases: ReadonlyArray<readonly [string, ReadonlyArray<string>, string]> = [
  ["parse + pretty print", [], "."],
  ["parse + compact print", ["-c"], "."],
  ["length", [], "length"],
  ["select + project", ["-c"], ".[] | select(.active) | {id, name}"],
  ["sum a field", [], "map(.price) | add"],
  ["group_by", ["-c"], "group_by(.tags | length) | map({n: length, total: map(.id) | add})"],
  ["raw strings", ["-r"], ".[] | .label"]
]

const cli = fileURLToPath(new URL("../examples/jq-cli.ts", import.meta.url))
const decoder = new TextDecoder()

const time = (transform: () => void): number => {
  const nowValue = performance.now()
  transform()
  return performance.now() - nowValue
}
const best = (transform: () => number): number => {
  let currentInfinity = Infinity
  for (let index = 0; index < runs; index++) currentInfinity = Math.min(currentInfinity, transform())
  return currentInfinity
}
const ms = (count: number) => `${count.toFixed(0).padStart(6)} ms`
const ratio = (ours: number, theirs: number) => `${(ours / theirs).toFixed(2)}x`.padStart(6)

let mismatches = 0
for (const [name, flags, filter] of cases) {
  let expected = ""
  const jq = best(() =>
    time(() => {
      expected = execFileSync("jq", [...flags, filter, file], { maxBuffer: 1 << 30 }).toString()
    })
  )
  console.log(`${name}: jq ${flags.join(" ")} '${filter}'`)
  console.log(`  ${"jq".padEnd(12)} ${ms(jq)}`)
  const program = Jq.compile(filter)
  const options: Jq.Options = { compact: flags.includes("-c"), raw: flags.includes("-r") }
  for (const backend of backends) {
    let core = Infinity
    const wall = best(() =>
      time(() => {
        const spawnSyncResult = spawnSync(
          process.execPath,
          [
            "--experimental-strip-types",
            "--no-warnings",
            cli,
            "--timings",
            "--backend",
            backend,
            ...flags,
            filter,
            file
          ],
          { maxBuffer: 1 << 30 }
        )
        if (spawnSyncResult.stdout.toString() !== expected) {
          mismatches++
          console.log(`  ${backend}: output differs from jq's`)
        }
        const match = /read ([\d.]+) ms, run ([\d.]+) ms, write ([\d.]+) ms/.exec(spawnSyncResult.stderr.toString())
        if (match !== null) core = Math.min(core, Number(match[1]) + Number(match[2]) + Number(match[3]))
      })
    )
    const warm = best(() => time(() => Jq.run(program, decoder.decode(bytes), { ...options, backend })))
    console.log(
      `  ${backend.padEnd(12)} cli ${ms(wall)} ${ratio(wall, jq)}   core ${ms(core)} ${ratio(core, jq)}   warm ${ms(warm)} ${ratio(warm, jq)}`
    )
  }
}

rmSync(dir, { recursive: true, force: true })
if (mismatches > 0) {
  console.error(`\n${mismatches} runs printed something other than jq`)
  process.exitCode = 1
}

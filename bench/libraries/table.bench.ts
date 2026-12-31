/**
 * The library comparison in docs/ARCHITECTURE.md: times this package and
 * other JavaScript parser libraries on the same JSON documents, in three
 * processes (`measure.bench.ts`), and prints the Markdown table of the medians.
 *
 * Run with `vp run bench:libraries`; `--write` also replaces the table in the
 * document. The times depend on the machine, so the published table comes
 * from the Library table workflow.
 */
import { execFileSync } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as Array from "effect/Array"
import * as Order from "effect/Order"
import { median } from "../compare.ts"

const sizes = ["1 KB", "60 KB", "600 KB"] as const
export type DocumentSize = (typeof sizes)[number]

/** The npm packages compared, with their names. */
const libraries = {
  chevrotain: "Chevrotain",
  peggy: "Peggy",
  parsimmon: "Parsimmon",
  parjs: "Parjs",
  "ohm-js": "Ohm",
  arcsecond: "Arcsecond"
}
const own = ["json-fast.ts, JIT", "json.ts, JIT", "json.ts, interpreted"] as const
export type ParserName = "JSON.parse" | (typeof own)[number] | keyof typeof libraries

const root = new URL("../../", import.meta.url)

type Times = Readonly<Record<ParserName, Readonly<Partial<Record<DocumentSize, number>>>>>

const processes = 3
const runs = globalThis.Array.from({ length: processes }, (_, index): Times => {
  console.error(`process ${index + 1} of ${processes}`)
  const output = execFileSync(
    process.execPath,
    ["--experimental-strip-types", new URL("measure.bench.ts", import.meta.url).pathname],
    { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }
  )
  // SAFETY: what `measure.bench.ts` prints
  return JSON.parse(output) as Times
})

/** A parser's median time in milliseconds, or `NaN` where it isn't timed. */
const time = (name: ParserName, size: DocumentSize): number => median(runs.map((times) => times[name][size] ?? NaN))

const version = (name: string): string => {
  const file = new URL(`node_modules/${name}/package.json`, root)
  // SAFETY: every npm package has a version
  return (JSON.parse(fs.readFileSync(file, "utf8")) as { readonly version: string }).version
}

const duration = (ms: number): string => {
  if (ms < 0.1) return `${(ms * 1000).toPrecision(3)} µs`
  return ms < 1000 ? `${ms.toPrecision(3)} ms` : `${(ms / 1000).toPrecision(3)} s`
}
const cell = (name: ParserName, size: DocumentSize): string => {
  const ms = time(name, size)
  if (Number.isNaN(ms)) return "—"
  if (name === "JSON.parse") return duration(ms)
  const ratio = ms / time("JSON.parse", size)
  return `${duration(ms)} (${ratio < 10 ? ratio.toFixed(1) : Math.round(ratio)}×)`
}

const rows: ReadonlyArray<{ readonly name: ParserName; readonly label: string }> = [
  { name: "JSON.parse", label: "`JSON.parse`" },
  ...own.map((name) => ({ name, label: `effect-parse ${name.replace(/^\S+(?=,)/, "`$&`")}` })),
  // SAFETY: the keys of `libraries`
  ...(Object.entries(libraries) as Array<[keyof typeof libraries, string]>).map(([name, label]) => ({
    name,
    label: `${label} ${version(name)}`
  }))
]
const table = [
  `Node ${process.versions.node}, ${os.cpus()[0]?.model.trim() ?? "unknown CPU"}:`,
  "",
  `| Parser | ${sizes.join(" | ")} |`,
  `| --- |${" --- |".repeat(sizes.length)}`,
  ...Array.sort(
    rows,
    Order.mapInput(Order.Number, (row: (typeof rows)[number]) => time(row.name, "1 KB"))
  ).map(({ label, name }) => `| ${label} | ${sizes.map((size) => cell(name, size)).join(" | ")} |`)
].join("\n")
console.log(table)

if (process.argv.includes("--write")) {
  const file = new URL("docs/ARCHITECTURE.md", root)
  const text = fs.readFileSync(file, "utf8")
  const markers = /(<!-- library-table -->\n)[^]*(\n<!-- \/library-table -->)/
  if (!markers.test(text)) throw new Error("docs/ARCHITECTURE.md has no library-table markers")
  fs.writeFileSync(
    file,
    text.replace(markers, (_, start: string, end: string) => `${start}\n${table}\n${end}`)
  )
}

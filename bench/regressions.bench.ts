/**
 * The regression gate: times the tracked benchmarks (`tracked.bench.ts`) on
 * a base commit and on the working tree, and fails if one got slower.
 *
 * Two processes running the same code differ by several percent, so the
 * commits run in alternating processes, in pairs whose order swaps, and a case
 * counts as slower only if its median ratio passes the threshold in two
 * separate batches of pairs. The second batch runs only if the first finds
 * something.
 *
 * Run with `vp run bench:regressions`. Arguments, all optional:
 *
 * - `--base=origin/trunk` is the commit to compare with (by default, where
 *   the branch left `origin/trunk`);
 * - `--threshold=10` is the slowdown that fails, in percent;
 * - `--pairs=5` sets the pairs of processes in a batch;
 * - `--accept` reports a slowdown without failing.
 *
 * It exits with 2 for a slowdown, and writes its table to
 * `GITHUB_STEP_SUMMARY` too where that is set.
 */
import { execFileSync } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import * as Arr from "effect/Array"
import * as Option from "effect/Option"
import { compare, slower, type Pair } from "./compare.ts"

const args = process.argv.slice(2)
const option = (name: string, otherwise: () => string): string =>
  Option.match(
    Arr.findFirst(args, (arg) => arg.startsWith(`--${name}=`)),
    { onNone: otherwise, onSome: (arg) => arg.slice(name.length + 3) }
  )
const positive = (name: string, otherwise: string): number => {
  const value = Number(option(name, () => otherwise))
  if (!(value > 0)) throw new Error(`--${name} must be a positive number`)
  return value
}
const git = (...rest: ReadonlyArray<string>): string => execFileSync("git", rest, { encoding: "utf8" }).trim()

const threshold = positive("threshold", "10") / 100
const batch = positive("pairs", "5")
const accept = args.includes("--accept")
const headDir = git("rev-parse", "--show-toplevel")
const base = git("rev-parse", "--verify", `${option("base", () => git("merge-base", "origin/trunk", "HEAD"))}^{commit}`)

/** Checks the base commit out into `dir`, builds it, and gives it this commit's benchmarks. */
const prepare = (dir: string): void => {
  git("worktree", "add", "--detach", dir, base)
  const vp = (...rest: ReadonlyArray<string>) =>
    // The hooks are the shared repository's: an install in the worktree must not set them
    execFileSync("vp", rest, { cwd: dir, stdio: "inherit", env: { ...process.env, VP_GIT_HOOKS: "0" } })
  vp("install", "--frozen-lockfile")
  vp("run", "build")
  for (const folder of ["bench", "examples"]) {
    for (const file of fs.readdirSync(path.join(headDir, folder))) {
      if (file.endsWith(".ts")) fs.copyFileSync(path.join(headDir, folder, file), path.join(dir, folder, file))
    }
  }
}

const time = (dir: string, ...flags: ReadonlyArray<string>): Record<string, number> =>
  // SAFETY: what `tracked.bench.ts` prints
  JSON.parse(
    execFileSync(process.execPath, ["--experimental-strip-types", "bench/tracked.bench.ts", ...flags], {
      cwd: dir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"]
    })
  ) as Record<string, number>

const runBatch = (baseDir: string): ReadonlyArray<Pair> =>
  Array.from({ length: batch }, (_, i) => {
    console.log(`pair ${i + 1} of ${batch}`)
    const onBase = () => time(baseDir, "--skip-failing")
    if (i % 2 === 0) return { base: onBase(), head: time(headDir) }
    const head = time(headDir)
    return { base: onBase(), head }
  })

interface Measured {
  readonly pairs: ReadonlyArray<Pair>
  /** The cases slower than the threshold in both batches. */
  readonly regressed: ReadonlyArray<string>
}

const measure = (): Measured => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "effect-parse-bench-"))
  const baseDir = path.join(temporary, "base")
  try {
    prepare(baseDir)
    const first = runBatch(baseDir)
    const suspects = slower(first, threshold)
    if (Arr.isReadonlyArrayEmpty(suspects)) return { pairs: first, regressed: [] }
    console.log(`checking again: ${suspects.join("; ")}`)
    const second = runBatch(baseDir)
    const again = slower(second, threshold)
    return { pairs: [...first, ...second], regressed: suspects.filter((name) => again.includes(name)) }
  } finally {
    git("worktree", "remove", "--force", baseDir)
    fs.rmSync(temporary, { recursive: true, force: true })
  }
}

const { pairs, regressed } = measure()
const rows = compare(pairs)
if (Arr.isReadonlyArrayEmpty(rows)) throw new Error("no tracked benchmark ran on both commits")
const uncompared = Object.keys(pairs[0]?.head ?? {}).filter((name) => !rows.some((row) => row.name === name))

const percent = (ratio: number) => `${ratio >= 1 ? "+" : ""}${((ratio - 1) * 100).toFixed(1)}%`
const limit = `${(threshold * 100).toFixed(0)}%`
const verdict = Arr.match(regressed, {
  onEmpty: () => `No tracked benchmark is more than ${limit} slower than \`${base.slice(0, 7)}\`.`,
  onNonEmpty: () =>
    `${regressed.length} of ${rows.length} tracked benchmarks are more than ${limit} slower than \`${base.slice(0, 7)}\`${accept ? " (accepted)" : ""}.`
})
const report = [
  "## Benchmarks",
  "",
  verdict,
  "",
  "| Case | Base | Head | Change | |",
  "| --- | ---: | ---: | ---: | --- |",
  ...rows.map(
    (row) =>
      `| ${row.name} | ${row.base.toFixed(2)} ms | ${row.head.toFixed(2)} ms | ${percent(row.ratio)} | ${regressed.includes(row.name) ? "slower" : ""} |`
  ),
  "",
  `Medians over ${pairs.length} pairs of processes, each the best of 30 runs.`,
  ...Arr.match(uncompared, {
    onEmpty: () => [],
    onNonEmpty: (names) => ["", `Didn't run on the base commit: ${names.join("; ")}.`]
  }),
  ""
].join("\n")

console.log(report)
if (process.env.GITHUB_STEP_SUMMARY !== undefined) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, report)
if (Arr.isReadonlyArrayNonEmpty(regressed) && !accept) process.exitCode = 2

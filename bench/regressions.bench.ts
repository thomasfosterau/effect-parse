/**
 * The regression gate: times the tracked benchmarks (`tracked.bench.ts`) on
 * a base commit and on the working tree, and fails if one got slower.
 *
 * Two processes running the same code differ by several percent, so the
 * commits run in alternating processes, in pairs whose order swaps, and a case
 * counts as slower only if its median ratio passes the threshold in two
 * separate batches of pairs. The second batch runs only if the first finds
 * something. Both run from sibling folders of one temporary directory: where a
 * file is on disk changes how fast V8 runs it, by up to 10% for a short case.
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
import * as Array from "effect/Array"
import * as Option from "effect/Option"
import { compare, slower, type Pair } from "./compare.ts"

const args = process.argv.slice(2)
const option = (name: string, otherwise: () => string): string =>
  Option.match(
    Array.findFirst(args, (arg) => arg.startsWith(`--${name}=`)),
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

/** Checks `commit` out into `dir` and installs what it depends on. */
const checkout = (dir: string, commit: string, ...manifests: ReadonlyArray<string>) => {
  git("worktree", "add", "--detach", dir, commit)
  for (const file of manifests) fs.copyFileSync(path.join(headDir, file), path.join(dir, file))
  const vp = (...rest: ReadonlyArray<string>) =>
    // The hooks are the shared repository's: an install in the worktree must not set them
    execFileSync("vp", rest, { cwd: dir, stdio: "inherit", env: { ...process.env, VP_GIT_HOOKS: "0" } })
  vp("install", "--frozen-lockfile")
  return vp
}

/** Gives a checkout the working tree's benchmarks. */
const copyBenchmarks = (dir: string): void => {
  for (const folder of ["bench", "examples"]) {
    for (const file of fs.readdirSync(path.join(headDir, folder))) {
      if (file.endsWith(".ts")) fs.copyFileSync(path.join(headDir, folder, file), path.join(dir, folder, file))
    }
  }
}

const prepareBase = (dir: string): void => {
  checkout(dir, base)("run", "build")
  copyBenchmarks(dir)
}

/** A copy of the working tree, which is built already, uncommitted changes included. */
const prepareHead = (dir: string): void => {
  checkout(dir, "HEAD", "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml")
  fs.cpSync(path.join(headDir, "dist"), path.join(dir, "dist"), { recursive: true })
  copyBenchmarks(dir)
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

const runBatch = (baseDir: string, copyDir: string): ReadonlyArray<Pair> =>
  globalThis.Array.from({ length: batch }, (_, index) => {
    console.log(`pair ${index + 1} of ${batch}`)
    const onBase = () => time(baseDir, "--skip-failing")
    if (index % 2 === 0) return { base: onBase(), head: time(copyDir) }
    const head = time(copyDir)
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
  const copyDir = path.join(temporary, "head")
  try {
    prepareBase(baseDir)
    prepareHead(copyDir)
    const first = runBatch(baseDir, copyDir)
    const suspects = slower(first, threshold)
    if (Array.isReadonlyArrayEmpty(suspects)) return { pairs: first, regressed: [] }
    console.log(`checking again: ${suspects.join("; ")}`)
    const second = runBatch(baseDir, copyDir)
    const again = slower(second, threshold)
    return { pairs: [...first, ...second], regressed: suspects.filter((name) => again.includes(name)) }
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true })
    git("worktree", "prune")
  }
}

const { pairs, regressed } = measure()
const rows = compare(pairs)
if (Array.isReadonlyArrayEmpty(rows)) throw new Error("no tracked benchmark ran on both commits")
const uncompared = Object.keys(pairs[0]?.head ?? {}).filter((name) => !rows.some((row) => row.name === name))

const percent = (ratio: number) => `${ratio >= 1 ? "+" : ""}${((ratio - 1) * 100).toFixed(1)}%`
const limit = `${(threshold * 100).toFixed(0)}%`
const verdict = Array.match(regressed, {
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
  ...Array.match(uncompared, {
    onEmpty: () => [],
    onNonEmpty: (names) => ["", `Didn't run on the base commit: ${names.join("; ")}.`]
  }),
  ""
].join("\n")

console.log(report)
if (process.env.GITHUB_STEP_SUMMARY !== undefined) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, report)
if (Array.isReadonlyArrayNonEmpty(regressed) && !accept) process.exitCode = 2

/**
 * A deterministic corpus for the differential tests and the benchmarks: a
 * directory tree of source-like text in several languages, with the files
 * ripgrep treats specially (ignore files, hidden files, a binary file, a
 * UTF-16 file, long lines, CRLF line endings).
 *
 * @since 0.0.0
 */
import * as Fs from "node:fs"
import * as Path from "node:path"

import { at as arrayAt } from "../../../src/internal/array.ts"
/** A small, seeded PRNG (mulberry32), so every run builds the same corpus. */
const random = (seed: number) => {
  let shifted = seed >>> 0
  return (): number => {
    shifted = (shifted + 0x6d2b79f5) >>> 0
    let currentShifted = shifted
    currentShifted = Math.imul(currentShifted ^ (currentShifted >>> 15), currentShifted | 1)
    currentShifted ^= currentShifted + Math.imul(currentShifted ^ (currentShifted >>> 7), currentShifted | 61)
    return ((currentShifted ^ (currentShifted >>> 14)) >>> 0) / 4294967296
  }
}

const words = [
  "parser",
  "token",
  "stream",
  "input",
  "offset",
  "error",
  "result",
  "value",
  "match",
  "search",
  "buffer",
  "line",
  "column",
  "effect",
  "context",
  "layer",
  "service",
  "schema",
  "string",
  "number",
  "array",
  "record",
  "option",
  "either",
  "struct",
  "class",
  "function",
  "return",
  "const",
  "let",
  "async",
  "await",
  "yield",
  "Sherlock",
  "Holmes",
  "Watson",
  "Moriarty",
  "Baker",
  "Street",
  "detective",
  "mystery",
  "clue",
  "evidence",
  "naïve",
  "café",
  "Ωμέγα",
  "λόγος",
  "日本語",
  "テキスト",
  "русский",
  "текст",
  "emoji",
  "🦀",
  "ß",
  "ẞ",
  "Straße"
]

const identifiers = ["fooBar", "foo_bar", "FOO_BAR", "x1", "y2", "zeta", "alpha_beta", "parseInput", "runEffect"]

/**
 * The shape of a generated corpus.
 *
 * @since 0.0.0
 */
export interface CorpusOptions {
  /** Number of ordinary text files. */
  readonly files: number
  /** Lines per file. */
  readonly lines: number
  readonly seed: number
}

const languages: ReadonlyArray<readonly [string, (pick: () => string, n: () => number) => string]> = [
  [
    "ts",
    (firstCallback, secondCallback) =>
      `export const ${firstCallback()}_${secondCallback()} = (${firstCallback()}: number) => ${firstCallback()}.${firstCallback()}(${secondCallback()}) // TODO ${firstCallback()} ${firstCallback()}`
  ],
  [
    "rs",
    (firstCallback, secondCallback) =>
      `fn ${firstCallback()}_${secondCallback()}(${firstCallback()}: &str) -> Result<${firstCallback()}, Error> { ${firstCallback()}(${secondCallback()}) } // FIXME ${firstCallback()}`
  ],
  [
    "py",
    (firstCallback, secondCallback) =>
      `def ${firstCallback()}_${secondCallback()}(${firstCallback()}, ${firstCallback()}=${secondCallback()}):  # ${firstCallback()} ${firstCallback()} ${firstCallback()}`
  ],
  [
    "md",
    (callback) =>
      `${callback()} ${callback()} ${callback()}, ${callback()} ${callback()}. ${callback()} ${callback()} ${callback()} ${callback()}!`
  ],
  [
    "txt",
    (firstCallback, secondCallback) =>
      `${firstCallback()} ${secondCallback()} ${firstCallback()} ${firstCallback()}\t${firstCallback()} ${firstCallback()} ${firstCallback()}@example.com ${secondCallback()}.${secondCallback()}.${secondCallback()}.${secondCallback()}`
  ]
]

/**
 * Writes the corpus under `root` (replacing it) and returns `root`.
 *
 * @example
 * ```ts
 * import * as Corpus from "./corpus.ts"
 *
 * Corpus.write("/tmp/corpus", { files: 50, lines: 200, seed: 1 })
 * ```
 *
 * @since 0.0.0
 */
export const write = (root: string, options: CorpusOptions): string => {
  Fs.rmSync(root, { recursive: true, force: true })
  const rand = random(options.seed)
  const pick = () => {
    const randValue = rand()
    return randValue < 0.1
      ? arrayAt(identifiers, Math.floor(rand() * identifiers.length))
      : arrayAt(words, Math.floor(rand() * words.length))
  }
  const num = () => Math.floor(rand() * 1000)
  const file = (relative: string, content: string | Uint8Array) => {
    const joinResult = Path.join(root, relative)
    Fs.mkdirSync(Path.dirname(joinResult), { recursive: true })
    Fs.writeFileSync(joinResult, content)
  }
  for (let index = 0; index < options.files; index++) {
    const [ext, line] = arrayAt(languages, index % languages.length)
    const dir = arrayAt(["src", "src/lib", "docs", "tests", "vendor/pkg", "build"], index % 6)
    const lines: Array<string> = []
    for (let innerIndex = 0; innerIndex < options.lines; innerIndex++) {
      const randValue = rand()
      lines.push(randValue < 0.05 ? "" : randValue < 0.08 ? `    ${line(pick, num)}` : line(pick, num))
    }
    file(`${dir}/file${index}.${ext}`, lines.join("\n") + (index % 7 === 3 ? "" : "\n"))
  }
  file(".gitignore", "build/\n*.log\n!keep.log\n")
  file("vendor/.ignore", "pkg/file10.*\n")
  file(".hidden/secret.txt", "Sherlock hidden secret\nparser hidden\n")
  file(".dotfile", "parser in a dotfile\n")
  file("debug.log", "parser log line\n")
  file("keep.log", "parser kept log line\n")
  file("crlf.txt", "Sherlock Holmes\r\nparser crlf\r\nlast line\r\n")
  file("long.txt", `${"parser ".repeat(3000)}\nshort parser line\n`)
  file(
    "binary.dat",
    new Uint8Array([
      ...new TextEncoder().encode("parser before\n"),
      0,
      1,
      2,
      ...new TextEncoder().encode("\nparser after\n")
    ])
  )
  const utf16 = "Sherlock in UTF-16\nparser utf16\n"
  const le = new Uint8Array(2 + utf16.length * 2)
  le[0] = 0xff
  le[1] = 0xfe
  for (let index = 0; index < utf16.length; index++) {
    le[2 + 2 * index] = utf16.charCodeAt(index) & 0xff
    le[3 + 2 * index] = utf16.charCodeAt(index) >> 8
  }
  file("utf16.txt", le)
  file("empty.txt", "")
  file("no-newline.txt", "parser without newline")
  // A git repository marker, so .gitignore applies.
  Fs.mkdirSync(Path.join(root, ".git"), { recursive: true })
  return root
}

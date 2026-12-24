/**
 * A benchmark of `Markdown` against markdown-it, micromark and mdast's parser
 * on the same documents: this repository's guide (long paragraphs, code and
 * tables), and every example of the CommonMark spec (short, dense and odd).
 *
 * They don't do the same work. `Markdown` and `mdast-util-from-markdown`, which
 * runs micromark, build a tree in which every node has its source range.
 * markdown-it builds tokens that have only the lines of blocks. micromark alone
 * is timed as it is used alone, writing HTML.
 *
 * Run with `vp run bench:markdown`.
 */
import { readFile } from "node:fs/promises"
import * as Result from "effect/Result"
import { Markdown } from "@thomasfosterau/effect-parse"
import MarkdownIt from "markdown-it"
import { fromMarkdown } from "mdast-util-from-markdown"
import { micromark } from "micromark"
import examples from "../test/fixtures/markdown/commonmark-0.31.2.json" with { type: "json" }
import { bestOf } from "./shared.ts"

const documents = [
  { name: "docs/guide.md", text: await readFile(new URL("../docs/guide.md", import.meta.url), "utf8") },
  { name: "CommonMark examples", text: examples.map(({ markdown }) => markdown).join("\n\n") }
]

const commonmark = new MarkdownIt("commonmark")
const withTables = new MarkdownIt({ html: true, linkify: false })

const parsers: ReadonlyArray<{ readonly name: string; readonly parse: (text: string) => void }> = [
  { name: "Markdown.parse", parse: (text) => Markdown.parse(text) },
  {
    name: "Markdown.parse, all extensions",
    parse: (text) => Markdown.parse(text, { extensions: Markdown.gfm })
  },
  { name: "markdown-it, commonmark", parse: (text) => commonmark.parse(text, {}) },
  { name: "markdown-it, tables and strikethrough", parse: (text) => withTables.parse(text, {}) },
  { name: "mdast-util-from-markdown", parse: fromMarkdown },
  { name: "micromark, to HTML", parse: (text) => micromark(text, { allowDangerousHtml: true }) }
]

for (const { name, text } of documents) {
  if (Result.isFailure(Markdown.parse(text, { extensions: Markdown.gfm }))) throw new Error(`${name} is over a limit`)
  const cases = parsers.map((parser) => ({ name: parser.name, run: () => parser.parse(text) }))
  const best = bestOf(cases, 40)
  console.log(`\n${name}: ${(text.length / 1000).toFixed(0)} K chars, best of 40 runs`)
  for (const c of cases) {
    const ms = best.get(c) ?? Infinity
    const speed = (text.length / 1000 / ms).toFixed(1)
    console.log(`  ${c.name.padEnd(38)} ${ms.toFixed(2).padStart(8)} ms ${speed.padStart(7)} M chars/s`)
  }
}

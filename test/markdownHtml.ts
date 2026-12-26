import * as Arr from "effect/Array"
import * as Match from "effect/Match"
import * as Option from "effect/Option"
import type { Markdown } from "../src/index.js"

const escape = (text: string): string =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;")

/** Percent-encodes what a URL can't hold, but for escapes it has already. */
const encodeUrl = (url: string): string =>
  url.replace(/%[0-9a-fA-F]{2}|[^\w;/?:@&=+$,.!~*'()#-]+/g, (s) =>
    /^%[0-9a-fA-F]{2}$/.test(s) ? s : encodeURIComponent(s)
  )

const titled = (title: Option.Option<string>): string =>
  Option.match(title, { onNone: () => "", onSome: (text) => ` title="${escape(text)}"` })

/**
 * Renders a tree as cmark-gfm does, byte for byte, to compare with the
 * examples of the specs. For tests only: it filters nothing.
 */
export const toHtml = (root: Markdown.Root): string => {
  const footnotes = new Map<string, Markdown.FootnoteDefinition>()
  /** The footnotes referred to, in that order, with how often. */
  const used = new Map<string, number>()
  const collect = (nodes: ReadonlyArray<Markdown.Block | Markdown.ListItem>): void =>
    nodes.forEach((node) => {
      if (node.type === "footnoteDefinition" && !footnotes.has(node.identifier)) footnotes.set(node.identifier, node)
      if (node.type === "blockquote" || node.type === "list" || node.type === "listItem") collect(node.children)
      if (node.type === "footnoteDefinition") collect(node.children)
    })
  collect(root.children)
  const labelOf = (identifier: string) => encodeUrl(footnotes.get(identifier)?.label ?? identifier)

  const inline = (node: Markdown.Inline): string =>
    Match.value(node).pipe(
      Match.discriminatorsExhaustive("type")({
        text: ({ value }) => escape(value),
        break: () => "<br />\n",
        inlineCode: ({ value }) => `<code>${escape(value)}</code>`,
        inlineMath: ({ value }) => `<math>${escape(value)}</math>`,
        emphasis: ({ children }) => `<em>${inlines(children)}</em>`,
        strong: ({ children }) => `<strong>${inlines(children)}</strong>`,
        delete: ({ children }) => `<del>${inlines(children)}</del>`,
        link: ({ children, title, url }) =>
          `<a href="${escape(encodeUrl(url))}"${titled(title)}>${inlines(children)}</a>`,
        image: ({ alt, title, url }) => `<img src="${escape(encodeUrl(url))}" alt="${escape(alt)}"${titled(title)} />`,
        footnoteReference: ({ identifier }) => {
          const count = (used.get(identifier) ?? 0) + 1
          used.set(identifier, count)
          const index = Array.from(used.keys()).indexOf(identifier) + 1
          const id = `${labelOf(identifier)}${count === 1 ? "" : `-${count}`}`
          return `<sup class="footnote-ref"><a href="#fn-${labelOf(identifier)}" id="fnref-${id}" data-footnote-ref>${index}</a></sup>`
        },
        html: ({ value }) => value
      })
    )
  const inlines = (nodes: ReadonlyArray<Markdown.Inline>): string => nodes.map(inline).join("")

  const cells = (row: Markdown.TableRow, tag: string, align: Markdown.Table["align"]): string => {
    const columns = align.map((side, i) => {
      const attribute = Option.match(side, { onNone: () => "", onSome: (name) => ` align="${name}"` })
      const content = Option.match(Arr.get(row.children, i), {
        onNone: () => "",
        onSome: (cell) => inlines(cell.children)
      })
      return `<${tag}${attribute}>${content}</${tag}>\n`
    })
    return `<tr>\n${columns.join("")}</tr>\n`
  }

  const item = (node: Markdown.ListItem, isTight: boolean): string => {
    const checkbox = Option.match(node.checked, {
      onNone: () => "",
      onSome: (done) => `<input type="checkbox" ${done ? 'checked="" ' : ""}disabled="" /> `
    })
    const content = node.children.reduce((html, child, i) => {
      const next = block(child, isTight, i === 0 ? checkbox : "")
      const isInline = next === "" || (isTight && child.type === "paragraph" && html === "")
      return `${html}${isInline || html.endsWith("\n") ? "" : "\n"}${next}`
    }, "")
    return `<li>${content}</li>\n`
  }

  /** `prefix` goes at the start of a paragraph's text. */
  const block = (node: Markdown.Block, isTight = false, prefix = ""): string =>
    Match.value(node).pipe(
      Match.discriminatorsExhaustive("type")({
        paragraph: ({ children }) => {
          const content = `${prefix}${inlines(children)}`
          return isTight ? content : `<p>${content}</p>\n`
        },
        heading: ({ children, depth }) => `<h${depth}>${inlines(children)}</h${depth}>\n`,
        thematicBreak: () => "<hr />\n",
        blockquote: ({ children }) => `<blockquote>\n${blocks(children)}</blockquote>\n`,
        list: ({ children, ordered, spread, start }) => {
          const tag = ordered ? "ol" : "ul"
          const first = Option.match(start, { onNone: () => "", onSome: (n) => (n === 1 ? "" : ` start="${n}"`) })
          const items = children.map((child) => item(child, !spread && !children.some((c) => c.spread)))
          return `<${tag}${first}>\n${items.join("")}</${tag}>\n`
        },
        code: ({ lang, value }) => {
          const name = Option.match(lang, { onNone: () => "", onSome: (s) => ` class="language-${escape(s)}"` })
          return `<pre><code${name}>${value === "" ? "" : `${escape(value)}\n`}</code></pre>\n`
        },
        math: ({ value }) => `<math display="block">${escape(value)}</math>\n`,
        html: ({ value }) => `${value}\n`,
        definition: () => "",
        footnoteDefinition: () => "",
        table: ({ align, children: [header, ...rows] }) => {
          const head = header === undefined ? "" : `<thead>\n${cells(header, "th", align)}</thead>\n`
          const body = rows.map((row) => cells(row, "td", align)).join("")
          return `<table>\n${head}${body === "" ? "" : `<tbody>\n${body}</tbody>\n`}</table>\n`
        }
      })
    )
  const blocks = (nodes: ReadonlyArray<Markdown.Block>): string => nodes.map((node) => block(node)).join("")

  const body = blocks(root.children)
  // A footnote may be the first to refer to another: `forEach` visits what is added meanwhile
  const notes: Array<{ readonly identifier: string; readonly html: string }> = []
  used.forEach((_, identifier) => {
    notes.push({ identifier, html: blocks(footnotes.get(identifier)?.children ?? []) })
  })
  if (Arr.isReadonlyArrayEmpty(notes)) return body
  const listed = notes.map(({ html, identifier }, i) => {
    const label = labelOf(identifier)
    const links = Arr.makeBy(used.get(identifier) ?? 0, (n) => {
      const suffix = n === 0 ? "" : `-${n + 1}`
      const mark = n === 0 ? "" : `<sup class="footnote-ref">${n + 1}</sup>`
      const index = `${i + 1}${suffix}`
      return `<a href="#fnref-${label}${suffix}" class="footnote-backref" data-footnote-backref data-footnote-backref-idx="${index}" aria-label="Back to reference ${index}">↩${mark}</a>`
    }).join(" ")
    const content = html.endsWith("</p>\n") ? `${html.slice(0, -5)} ${links}</p>\n` : `${html}${links}\n`
    return `<li id="fn-${label}">\n${content}</li>\n`
  })
  return `${body}<section class="footnotes" data-footnotes>\n<ol>\n${listed.join("")}</ol>\n</section>\n`
}

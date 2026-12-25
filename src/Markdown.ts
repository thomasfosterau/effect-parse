/**
 * Markdown to a typed syntax tree: [CommonMark](https://spec.commonmark.org/0.31.2/)
 * 0.31.2, with the extensions of
 * [GitHub Flavored Markdown](https://github.github.com/gfm/) and footnotes,
 * each of them optional.
 *
 * The tree is close to [mdast](https://github.com/syntax-tree/mdast): the
 * same node types and fields, with these differences.
 *
 * - Every node has a `span`, the offsets in the input it came from, in place
 *   of `position`.
 * - An absent value is an `Option`. The schemas encode it as `null`, as
 *   mdast's own JSON has it.
 * - Reference links and images are resolved: they are `link` and `image`
 *   nodes like the rest. The definitions are kept as `definition` nodes.
 *
 * Every string is valid Markdown, so parsing fails only at the limits of
 * {@link ParserOptions}. Raw HTML is kept as `html` nodes (unless the `html`
 * option is `false`) and URLs as they are
 * written, `javascript:` ones included: **sanitise what you render**.
 *
 * @example
 * ```ts
 * import { Result } from "effect"
 * import { Markdown } from "@thomasfosterau/effect-parse"
 *
 * const root = Result.getOrThrow(Markdown.parse("# Hello, *world*"))
 * root.children[0]?.type // "heading"
 * ```
 *
 * @since 0.10.0
 */
import type * as Option from "effect/Option"
import type * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import { Fail } from "./Input.js"
import type { State } from "./Input.js"
import * as Blocks from "./internal/markdown/blocks.js"
import { Inlines } from "./internal/markdown/inlines.js"
import type { ParseError } from "./ParseError.js"
import { withoutStack } from "./ParseError.js"
import * as Parser from "./Parser.js"

// -----------------------------------------------------------------------------
// Nodes
// -----------------------------------------------------------------------------

/**
 * What a node's schema encodes it to: plain JSON, with `null` for an absent
 * value.
 *
 * @since 0.10.0
 * @category models
 */
export type Encoded<A> =
  A extends Option.Option<infer B>
    ? Encoded<B> | null
    : A extends ReadonlyArray<infer B>
      ? ReadonlyArray<Encoded<B>>
      : A extends object
        ? { readonly [K in keyof A]: Encoded<A[K]> }
        : A

/**
 * The part of the input a node came from: UTF-16 offsets, `end` excluded.
 * What a container's lines start with (`> `, indentation) lies within the
 * spans of nodes that go on over several lines.
 *
 * @since 0.10.0
 * @category models
 */
export interface Span extends Parser.Span {}

/**
 * @since 0.10.0
 * @category schemas
 */
export const Span: Schema.Codec<Span, Encoded<Span>> = /*#__PURE__*/ Schema.Struct({
  start: Schema.Int,
  end: Schema.Int
})

const inlines = /*#__PURE__*/ Schema.Array(
  /*#__PURE__*/ Schema.suspend((): Schema.Codec<Inline, Encoded<Inline>> => Inline)
)
const blocks = /*#__PURE__*/ Schema.Array(
  /*#__PURE__*/ Schema.suspend((): Schema.Codec<Block, Encoded<Block>> => Block)
)

/**
 * Text. A soft line break is a `"\n"` in it.
 *
 * @since 0.10.0
 * @category models
 */
export interface Text {
  readonly type: "text"
  readonly value: string
  readonly span: Span
}

/**
 * @since 0.10.0
 * @category schemas
 */
export const Text: Schema.Codec<Text, Encoded<Text>> = /*#__PURE__*/ Schema.Struct({
  type: /*#__PURE__*/ Schema.Literal("text"),
  value: Schema.String,
  span: Span
})

/**
 * A hard line break.
 *
 * @since 0.10.0
 * @category models
 */
export interface Break {
  readonly type: "break"
  readonly span: Span
}

/**
 * @since 0.10.0
 * @category schemas
 */
export const Break: Schema.Codec<Break, Encoded<Break>> = /*#__PURE__*/ Schema.Struct({
  type: /*#__PURE__*/ Schema.Literal("break"),
  span: Span
})

/**
 * A code span.
 *
 * @since 0.10.0
 * @category models
 */
export interface InlineCode {
  readonly type: "inlineCode"
  readonly value: string
  readonly span: Span
}

/**
 * @since 0.10.0
 * @category schemas
 */
export const InlineCode: Schema.Codec<InlineCode, Encoded<InlineCode>> = /*#__PURE__*/ Schema.Struct({
  type: /*#__PURE__*/ Schema.Literal("inlineCode"),
  value: Schema.String,
  span: Span
})

/**
 * `*emphasis*`.
 *
 * @since 0.10.0
 * @category models
 */
export interface Emphasis {
  readonly type: "emphasis"
  readonly children: ReadonlyArray<Inline>
  readonly span: Span
}

/**
 * @since 0.10.0
 * @category schemas
 */
export const Emphasis: Schema.Codec<Emphasis, Encoded<Emphasis>> = /*#__PURE__*/ Schema.Struct({
  type: /*#__PURE__*/ Schema.Literal("emphasis"),
  children: inlines,
  span: Span
})

/**
 * `**strong**`.
 *
 * @since 0.10.0
 * @category models
 */
export interface Strong {
  readonly type: "strong"
  readonly children: ReadonlyArray<Inline>
  readonly span: Span
}

/**
 * @since 0.10.0
 * @category schemas
 */
export const Strong: Schema.Codec<Strong, Encoded<Strong>> = /*#__PURE__*/ Schema.Struct({
  type: /*#__PURE__*/ Schema.Literal("strong"),
  children: inlines,
  span: Span
})

/**
 * `~~struck through~~`, with the `strikethrough` extension.
 *
 * @since 0.10.0
 * @category models
 */
export interface Delete {
  readonly type: "delete"
  readonly children: ReadonlyArray<Inline>
  readonly span: Span
}

/**
 * @since 0.10.0
 * @category schemas
 */
export const Delete: Schema.Codec<Delete, Encoded<Delete>> = /*#__PURE__*/ Schema.Struct({
  type: /*#__PURE__*/ Schema.Literal("delete"),
  children: inlines,
  span: Span
})

/**
 * A link, of any kind: inline, by reference, or an autolink.
 *
 * @since 0.10.0
 * @category models
 */
export interface Link {
  readonly type: "link"
  /** With its escapes and character references replaced, but not percent-encoded. */
  readonly url: string
  readonly title: Option.Option<string>
  readonly children: ReadonlyArray<Inline>
  readonly span: Span
}

/**
 * @since 0.10.0
 * @category schemas
 */
export const Link: Schema.Codec<Link, Encoded<Link>> = /*#__PURE__*/ Schema.Struct({
  type: /*#__PURE__*/ Schema.Literal("link"),
  url: Schema.String,
  title: /*#__PURE__*/ Schema.OptionFromNullOr(Schema.String),
  children: inlines,
  span: Span
})

/**
 * An image.
 *
 * @since 0.10.0
 * @category models
 */
export interface Image {
  readonly type: "image"
  /** As a {@link Link}'s. */
  readonly url: string
  readonly title: Option.Option<string>
  /** The text of its description, without markup. */
  readonly alt: string
  readonly span: Span
}

/**
 * @since 0.10.0
 * @category schemas
 */
export const Image: Schema.Codec<Image, Encoded<Image>> = /*#__PURE__*/ Schema.Struct({
  type: /*#__PURE__*/ Schema.Literal("image"),
  url: Schema.String,
  title: /*#__PURE__*/ Schema.OptionFromNullOr(Schema.String),
  alt: Schema.String,
  span: Span
})

/**
 * `[^label]`, with the `footnotes` extension. There is one only where the footnote is defined.
 *
 * @since 0.10.0
 * @category models
 */
export interface FootnoteReference {
  readonly type: "footnoteReference"
  /** That of its {@link FootnoteDefinition}. */
  readonly identifier: string
  /** As it was written. */
  readonly label: string
  readonly span: Span
}

/**
 * @since 0.10.0
 * @category schemas
 */
export const FootnoteReference: Schema.Codec<
  FootnoteReference,
  Encoded<FootnoteReference>
> = /*#__PURE__*/ Schema.Struct({
  type: /*#__PURE__*/ Schema.Literal("footnoteReference"),
  identifier: Schema.String,
  label: Schema.String,
  span: Span
})

/**
 * Raw HTML, as it was written: a block, or a single tag or comment in text.
 *
 * @since 0.10.0
 * @category models
 */
export interface Html {
  readonly type: "html"
  readonly value: string
  readonly span: Span
}

/**
 * @since 0.10.0
 * @category schemas
 */
export const Html: Schema.Codec<Html, Encoded<Html>> = /*#__PURE__*/ Schema.Struct({
  type: /*#__PURE__*/ Schema.Literal("html"),
  value: Schema.String,
  span: Span
})

/**
 * Maths in text, `$…$` or `$$…$$`, with the `math` extension.
 *
 * @since 0.11.0
 * @category models
 */
export interface InlineMath {
  readonly type: "inlineMath"
  /** The TeX as it was written, without the white space around it. */
  readonly value: string
  readonly span: Span
}

/**
 * @since 0.11.0
 * @category schemas
 */
export const InlineMath: Schema.Codec<InlineMath, Encoded<InlineMath>> = /*#__PURE__*/ Schema.Struct({
  type: /*#__PURE__*/ Schema.Literal("inlineMath"),
  value: Schema.String,
  span: Span
})

/**
 * A paragraph.
 *
 * @since 0.10.0
 * @category models
 */
export interface Paragraph {
  readonly type: "paragraph"
  readonly children: ReadonlyArray<Inline>
  readonly span: Span
}

/**
 * @since 0.10.0
 * @category schemas
 */
export const Paragraph: Schema.Codec<Paragraph, Encoded<Paragraph>> = /*#__PURE__*/ Schema.Struct({
  type: /*#__PURE__*/ Schema.Literal("paragraph"),
  children: inlines,
  span: Span
})

/**
 * A heading, of either style.
 *
 * @since 0.10.0
 * @category models
 */
export interface Heading {
  readonly type: "heading"
  /** From 1 to 6. */
  readonly depth: 1 | 2 | 3 | 4 | 5 | 6
  readonly children: ReadonlyArray<Inline>
  readonly span: Span
}

/**
 * @since 0.10.0
 * @category schemas
 */
export const Heading: Schema.Codec<Heading, Encoded<Heading>> = /*#__PURE__*/ Schema.Struct({
  type: /*#__PURE__*/ Schema.Literal("heading"),
  depth: /*#__PURE__*/ Schema.Literals([1, 2, 3, 4, 5, 6]),
  children: inlines,
  span: Span
})

/**
 * A line across the page: `---`.
 *
 * @since 0.10.0
 * @category models
 */
export interface ThematicBreak {
  readonly type: "thematicBreak"
  readonly span: Span
}

/**
 * @since 0.10.0
 * @category schemas
 */
export const ThematicBreak: Schema.Codec<ThematicBreak, Encoded<ThematicBreak>> = /*#__PURE__*/ Schema.Struct({
  type: /*#__PURE__*/ Schema.Literal("thematicBreak"),
  span: Span
})

/**
 * A block quote.
 *
 * @since 0.10.0
 * @category models
 */
export interface Blockquote {
  readonly type: "blockquote"
  readonly children: ReadonlyArray<Block>
  readonly span: Span
}

/**
 * @since 0.10.0
 * @category schemas
 */
export const Blockquote: Schema.Codec<Blockquote, Encoded<Blockquote>> = /*#__PURE__*/ Schema.Struct({
  type: /*#__PURE__*/ Schema.Literal("blockquote"),
  children: blocks,
  span: Span
})

/**
 * An item of a {@link List}.
 *
 * @since 0.10.0
 * @category models
 */
export interface ListItem {
  readonly type: "listItem"
  /** Whether a blank line separates two of its children. */
  readonly spread: boolean
  /** With the `taskListItems` extension, whether a task is done; `None` if it is not a task. */
  readonly checked: Option.Option<boolean>
  readonly children: ReadonlyArray<Block>
  readonly span: Span
}

/**
 * @since 0.10.0
 * @category schemas
 */
export const ListItem: Schema.Codec<ListItem, Encoded<ListItem>> = /*#__PURE__*/ Schema.Struct({
  type: /*#__PURE__*/ Schema.Literal("listItem"),
  spread: Schema.Boolean,
  checked: /*#__PURE__*/ Schema.OptionFromNullOr(Schema.Boolean),
  children: blocks,
  span: Span
})

/**
 * A list.
 *
 * @since 0.10.0
 * @category models
 */
export interface List {
  readonly type: "list"
  readonly ordered: boolean
  /** The number of the first item of an ordered list. */
  readonly start: Option.Option<number>
  /**
   * Whether a blank line separates two of its items. CommonMark calls a list loose, and
   * puts the paragraphs of its items in `<p>`, when it or any of its items is `spread`.
   */
  readonly spread: boolean
  readonly children: ReadonlyArray<ListItem>
  readonly span: Span
}

/**
 * @since 0.10.0
 * @category schemas
 */
export const List: Schema.Codec<List, Encoded<List>> = /*#__PURE__*/ Schema.Struct({
  type: /*#__PURE__*/ Schema.Literal("list"),
  ordered: Schema.Boolean,
  start: /*#__PURE__*/ Schema.OptionFromNullOr(Schema.Int),
  spread: Schema.Boolean,
  children: /*#__PURE__*/ Schema.Array(ListItem),
  span: Span
})

/**
 * A code block, fenced or indented.
 *
 * @since 0.10.0
 * @category models
 */
export interface Code {
  readonly type: "code"
  /** The first word of the text after the opening fence. */
  readonly lang: Option.Option<string>
  /** The rest of that text. */
  readonly meta: Option.Option<string>
  /** Its lines, without the last line ending. */
  readonly value: string
  readonly span: Span
}

/**
 * @since 0.10.0
 * @category schemas
 */
export const Code: Schema.Codec<Code, Encoded<Code>> = /*#__PURE__*/ Schema.Struct({
  type: /*#__PURE__*/ Schema.Literal("code"),
  lang: /*#__PURE__*/ Schema.OptionFromNullOr(Schema.String),
  meta: /*#__PURE__*/ Schema.OptionFromNullOr(Schema.String),
  value: Schema.String,
  span: Span
})

/**
 * A block of maths between `$$`, with the `math` extension.
 *
 * @since 0.11.0
 * @category models
 */
export interface Math {
  readonly type: "math"
  /** The TeX as it was written, without the white space around it. */
  readonly value: string
  readonly span: Span
}

/**
 * @since 0.11.0
 * @category schemas
 */
export const Math: Schema.Codec<Math, Encoded<Math>> = /*#__PURE__*/ Schema.Struct({
  type: /*#__PURE__*/ Schema.Literal("math"),
  value: Schema.String,
  span: Span
})

/**
 * A link reference definition. The first of those with the same `identifier` is the one links use.
 *
 * @since 0.10.0
 * @category models
 */
export interface Definition {
  readonly type: "definition"
  /** The label with its case folded and its white space collapsed: what definitions are matched by. */
  readonly identifier: string
  /** As it was written. */
  readonly label: string
  /** As a {@link Link}'s. */
  readonly url: string
  readonly title: Option.Option<string>
  readonly span: Span
}

/**
 * @since 0.10.0
 * @category schemas
 */
export const Definition: Schema.Codec<Definition, Encoded<Definition>> = /*#__PURE__*/ Schema.Struct({
  type: /*#__PURE__*/ Schema.Literal("definition"),
  identifier: Schema.String,
  label: Schema.String,
  url: Schema.String,
  title: /*#__PURE__*/ Schema.OptionFromNullOr(Schema.String),
  span: Span
})

/**
 * `[^label]: …`, with the `footnotes` extension.
 *
 * @since 0.10.0
 * @category models
 */
export interface FootnoteDefinition {
  readonly type: "footnoteDefinition"
  /** As a {@link Definition}'s. */
  readonly identifier: string
  /** As it was written. */
  readonly label: string
  readonly children: ReadonlyArray<Block>
  readonly span: Span
}

/**
 * @since 0.10.0
 * @category schemas
 */
export const FootnoteDefinition: Schema.Codec<
  FootnoteDefinition,
  Encoded<FootnoteDefinition>
> = /*#__PURE__*/ Schema.Struct({
  type: /*#__PURE__*/ Schema.Literal("footnoteDefinition"),
  identifier: Schema.String,
  label: Schema.String,
  children: blocks,
  span: Span
})

/**
 * A cell of a {@link TableRow}.
 *
 * @since 0.10.0
 * @category models
 */
export interface TableCell {
  readonly type: "tableCell"
  readonly children: ReadonlyArray<Inline>
  readonly span: Span
}

/**
 * @since 0.10.0
 * @category schemas
 */
export const TableCell: Schema.Codec<TableCell, Encoded<TableCell>> = /*#__PURE__*/ Schema.Struct({
  type: /*#__PURE__*/ Schema.Literal("tableCell"),
  children: inlines,
  span: Span
})

/**
 * A row of a {@link Table}.
 *
 * @since 0.10.0
 * @category models
 */
export interface TableRow {
  readonly type: "tableRow"
  /** No more than the table has columns, but there may be fewer. */
  readonly children: ReadonlyArray<TableCell>
  readonly span: Span
}

/**
 * @since 0.10.0
 * @category schemas
 */
export const TableRow: Schema.Codec<TableRow, Encoded<TableRow>> = /*#__PURE__*/ Schema.Struct({
  type: /*#__PURE__*/ Schema.Literal("tableRow"),
  children: /*#__PURE__*/ Schema.Array(TableCell),
  span: Span
})

/**
 * A table, with the `tables` extension.
 *
 * @since 0.10.0
 * @category models
 */
export interface Table {
  readonly type: "table"
  /** The alignment of each column. */
  readonly align: ReadonlyArray<Option.Option<"left" | "center" | "right">>
  /** The header row, then the others. */
  readonly children: ReadonlyArray<TableRow>
  readonly span: Span
}

/**
 * @since 0.10.0
 * @category schemas
 */
export const Table: Schema.Codec<Table, Encoded<Table>> = /*#__PURE__*/ Schema.Struct({
  type: /*#__PURE__*/ Schema.Literal("table"),
  align: /*#__PURE__*/ Schema.Array(
    /*#__PURE__*/ Schema.OptionFromNullOr(/*#__PURE__*/ Schema.Literals(["left", "center", "right"]))
  ),
  children: /*#__PURE__*/ Schema.Array(TableRow),
  span: Span
})

/**
 * What text is made of.
 *
 * @since 0.10.0
 * @category models
 */
export type Inline =
  | Text
  | Break
  | InlineCode
  | InlineMath
  | Emphasis
  | Strong
  | Delete
  | Link
  | Image
  | FootnoteReference
  | Html

/**
 * @since 0.10.0
 * @category schemas
 */
export const Inline: Schema.Codec<Inline, Encoded<Inline>> = /*#__PURE__*/ Schema.Union([
  Text,
  Break,
  InlineCode,
  InlineMath,
  Emphasis,
  Strong,
  Delete,
  Link,
  Image,
  FootnoteReference,
  Html
])

/**
 * What a document, and each container in it, is made of.
 *
 * @since 0.10.0
 * @category models
 */
export type Block =
  | Paragraph
  | Heading
  | ThematicBreak
  | Blockquote
  | List
  | Code
  | Math
  | Html
  | Definition
  | FootnoteDefinition
  | Table

/**
 * @since 0.10.0
 * @category schemas
 */
export const Block: Schema.Codec<Block, Encoded<Block>> = /*#__PURE__*/ Schema.Union([
  Paragraph,
  Heading,
  ThematicBreak,
  Blockquote,
  List,
  Code,
  Math,
  Html,
  Definition,
  FootnoteDefinition,
  Table
])

/**
 * A document.
 *
 * @since 0.10.0
 * @category models
 */
export interface Root {
  readonly type: "root"
  readonly children: ReadonlyArray<Block>
  /** The whole input. */
  readonly span: Span
}

/**
 * The schema of a document. Its encoded form is plain JSON, for a tree that
 * is stored or sent elsewhere.
 *
 * @since 0.10.0
 * @category schemas
 */
export const Root: Schema.Codec<Root, Encoded<Root>> = /*#__PURE__*/ Schema.Struct({
  type: /*#__PURE__*/ Schema.Literal("root"),
  children: blocks,
  span: Span
})

/**
 * Any node of the tree. Tell them apart by `type`.
 *
 * @since 0.10.0
 * @category models
 */
export type Node = Root | Block | ListItem | TableRow | TableCell | Inline

// -----------------------------------------------------------------------------
// Parsing
// -----------------------------------------------------------------------------

/**
 * The extensions to CommonMark, each off unless it is `true`.
 *
 * @since 0.10.0
 * @category models
 */
export interface Extensions {
  /** Tables, with cells between `|`. */
  readonly tables?: boolean
  /** `~text~` and `~~text~~`. */
  readonly strikethrough?: boolean
  /** List items that start with `[ ]` or `[x]`. */
  readonly taskListItems?: boolean
  /** Links from `https://`, `http://` and `ftp://` URLs, `www.` domains and email addresses without `<>`. */
  readonly autolinkLiterals?: boolean
  /** `[^label]` and `[^label]: …`, as on GitHub. They are not in the GFM spec. */
  readonly footnotes?: boolean
  /**
   * Maths as TeX: `$…$` in text, and `$$…$$` in text or as a block. A `$` is
   * text where white space follows the first or precedes the second, or a
   * digit follows the second, so "$5 and $10" has no maths. `\$` is always
   * text. Not in the GFM spec, nor in {@link gfm}.
   *
   * @since 0.11.0
   */
  readonly math?: boolean
}

/**
 * Every extension but `math`: Markdown as GitHub reads it, except that maths is
 * text and nothing is filtered from raw HTML.
 *
 * @example
 * ```ts
 * import { Markdown } from "@thomasfosterau/effect-parse"
 *
 * Markdown.parse("- [x] ~~done~~", { extensions: Markdown.gfm })
 * ```
 *
 * @since 0.10.0
 * @category parsing
 */
export const gfm: Required<Extensions> = {
  tables: true,
  strikethrough: true,
  taskListItems: true,
  autolinkLiterals: true,
  footnotes: true,
  math: false
}

/**
 * Options of {@link parser} and {@link parse}.
 *
 * @since 0.10.0
 * @category models
 */
export interface ParserOptions {
  /** Defaults to none: plain CommonMark. See {@link gfm}. */
  readonly extensions?: Extensions
  /**
   * Whether raw HTML makes `html` nodes, as in CommonMark; the default. When
   * `false`, tags and comments are text, and what is between them is Markdown.
   *
   * @since 0.11.0
   */
  readonly html?: boolean
  /**
   * How deep nodes may nest: a child of the root is at depth 1. Defaults to
   * {@link defaultMaxDepth}. Parsing doesn't recurse, so it copes with any
   * depth (`Infinity` turns the limit off), but most programs that walk the
   * tree do, the schemas here included.
   */
  readonly maxDepth?: number
  /**
   * The longest input accepted, in UTF-16 code units. Defaults to `Infinity`:
   * parsing takes time in proportion to the input's length.
   */
  readonly maxLength?: number
}

/**
 * The `maxDepth` of {@link ParserOptions} unless it is given: 200.
 *
 * @since 0.10.0
 * @category parsing
 */
export const defaultMaxDepth = 200

/**
 * The input is beyond a limit of {@link ParserOptions}: the only way that
 * Markdown fails to parse, as the `cause` of the `ParseError`.
 *
 * @example
 * ```ts
 * import { Option, Result } from "effect"
 * import { Markdown } from "@thomasfosterau/effect-parse"
 *
 * const result = Markdown.parse("> > > deep", { maxDepth: 2 })
 * if (Result.isFailure(result) && Option.isSome(result.failure.cause)) {
 *   result.failure.cause.value.limit // "maxDepth"
 * }
 * ```
 *
 * @since 0.10.0
 * @category errors
 */
export class LimitError
  extends /*#__PURE__*/ Schema.TaggedError<LimitError, { readonly LimitError: unique symbol }>()("LimitError", {
    /** The option whose limit it is. */
    limit: /*#__PURE__*/ Schema.Literals(["maxDepth", "maxLength"]),
    /** What that option was. */
    maximum: Schema.Finite
  })
{
  override get message(): string {
    return this.limit === "maxDepth"
      ? `the document nests deeper than maxDepth: ${this.maximum}`
      : `the document is longer than maxLength: ${this.maximum}`
  }
}

const exceeded = (state: State<string>, limit: LimitError["limit"], maximum: number, offset: number): Fail =>
  state.failCause(
    "Cut",
    "Verify",
    withoutStack(() => new LimitError({ limit, maximum })),
    offset
  )

/**
 * A parser of a whole document, which takes the rest of the input. In a
 * stream it waits for the end, as a definition there can change what comes
 * before it.
 *
 * @example
 * ```ts
 * import { Effect, Stream } from "effect"
 * import { Markdown, ParserStream } from "@thomasfosterau/effect-parse"
 *
 * const document = Markdown.parser({ extensions: Markdown.gfm, maxLength: 1_000_000 })
 *
 * Stream.make("# Tit", "le\n\nText").pipe(
 *   ParserStream.parseAll(document),
 *   Effect.map((root) => root.children.length) // 2
 * )
 * ```
 *
 * @since 0.10.0
 * @category parsing
 */
export const parser = (options?: ParserOptions): Parser.Parser<Root, LimitError> => {
  const { extensions = {}, html = true, maxDepth = defaultMaxDepth, maxLength = Infinity } = options ?? {}
  const settings = {
    tables: extensions.tables === true,
    strikethrough: extensions.strikethrough === true,
    taskListItems: extensions.taskListItems === true,
    autolinkLiterals: extensions.autolinkLiterals === true,
    footnotes: extensions.footnotes === true,
    math: extensions.math === true,
    html,
    maxDepth
  }
  return Parser.make((state): Root | Fail => {
    const start = state.pos
    if (state.end - start > maxLength) return exceeded(state, "maxLength", maxLength, start)
    if (state.partial) return state.incomplete(0)
    // A replacement character is as long as what it replaces, so offsets stay the same
    const input = state.input.replaceAll("\0", "\uFFFD")
    const hasByteOrderMark = start === 0 && input.startsWith("\uFEFF")
    const document = Blocks.parse(input, hasByteOrderMark ? 1 : start, settings)
    if ("tooDeepAt" in document) return exceeded(state, "maxDepth", maxDepth, document.tooDeepAt)
    const { children, footnotes, links, pending } = document
    const inlines = new Inlines(settings, { links, footnotes })
    for (const { depth, out, source } of pending) {
      const tooDeepAt = inlines.parse(source, input, depth, out)
      if (tooDeepAt !== undefined) return exceeded(state, "maxDepth", maxDepth, tooDeepAt)
    }
    state.pos = state.end
    return { type: "root", children, span: { start, end: state.end } }
  }, "markdown")
}

/**
 * Parses a document. It succeeds on any input within the limits of
 * `options`.
 *
 * @example
 * ```ts
 * import { Result } from "effect"
 * import { Markdown } from "@thomasfosterau/effect-parse"
 *
 * Result.map(Markdown.parse("Hi"), (root) => root.children)
 * // Result.succeed([{
 * //   type: "paragraph",
 * //   children: [{ type: "text", value: "Hi", span: { start: 0, end: 2 } }],
 * //   span: { start: 0, end: 2 }
 * // }])
 * ```
 *
 * @since 0.10.0
 * @category parsing
 */
export const parse = (input: string, options?: ParserOptions): Result.Result<Root, ParseError<LimitError>> =>
  Parser.parse(parser(options), input)

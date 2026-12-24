/**
 * The pieces of Markdown whose syntax is a grammar: what the two phases
 * (`blocks.ts`, `inlines.ts`) run at a position they have reached. Neither
 * phase as a whole is one, since a container's lines and a delimiter run's
 * meaning both depend on what came before them.
 *
 * They run on states whose `compiledRun` is set, so that the many that fail
 * build no diagnostics.
 */
import * as Arr from "effect/Array"
import * as Option from "effect/Option"
import * as Ascii from "../../Ascii.js"
import { Fail, State } from "../../Input.js"
import * as Parser from "../../Parser.js"
import * as Token from "../../Token.js"
import * as C from "./characters.js"
import * as Entities from "./entities.js"

/** A state over `input` for the parsers here. */
export const stateOf = (input: string): State<string> => {
  const state = new State<string>(input)
  state.compiledRun = true
  return state
}

/** Runs `parser` at `offset`; on failure the cursor is back there. */
export const runAt = <A>(parser: Parser.Parser<A>, state: State<string>, offset: number): A | Fail => {
  state.pos = offset
  const value = parser.step(state)
  if (value === Fail) state.pos = offset
  return value
}

const isPunctuation = /*#__PURE__*/ Token.codePoints("ASCII punctuation", C.isAsciiPunctuation)

/** White space within a leaf block, which has no blank lines: so at most one line ending. */
const spaces0 = /*#__PURE__*/ Token.takeWhile(" \t\n")
const spaces1 = /*#__PURE__*/ Token.takeWhile(" \t\n", { min: 1 })
const blanks0 = /*#__PURE__*/ Token.takeWhile(" \t")

// ---- escapes and character references -----------------------------------------

const escaped = /*#__PURE__*/ Parser.preceded(
  /*#__PURE__*/ Token.literal("\\"),
  /*#__PURE__*/ Token.oneOf(isPunctuation)
)

const replacement = "\uFFFD"

const character = (radix: number) => (digits: string) => {
  const code = Number.parseInt(digits, radix)
  return code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff) ? replacement : String.fromCodePoint(code)
}

const numeric = /*#__PURE__*/ Parser.preceded(
  /*#__PURE__*/ Token.literal("#"),
  /*#__PURE__*/ Parser.alt(
    /*#__PURE__*/ Token.takeWhile(Ascii.isDigit, { min: 1, max: 7 }).pipe(
      /*#__PURE__*/ Parser.map(/*#__PURE__*/ character(10))
    ),
    /*#__PURE__*/ Parser.preceded(
      /*#__PURE__*/ Token.oneOf("xX"),
      /*#__PURE__*/ Token.takeWhile(Ascii.isHexDigit, { min: 1, max: 6 })
    ).pipe(/*#__PURE__*/ Parser.map(/*#__PURE__*/ character(16)))
  )
)

const named = /*#__PURE__*/ Token.takeWhile(Ascii.isAlphanumeric, { min: 1, max: 31 }).pipe(
  /*#__PURE__*/ Parser.filterMap((name) => Option.fromUndefinedOr(Entities.lookup(name)))
)

/** A character reference (`&amp;`, `&#35;`, `&#x22;`), as the characters it stands for. */
export const entity: Parser.Parser<string> = /*#__PURE__*/ Parser.delimited(
  /*#__PURE__*/ Token.literal("&"),
  /*#__PURE__*/ Parser.alt(numeric, named),
  /*#__PURE__*/ Token.literal(";")
)

const replacing = (parts: Parser.Parser<ReadonlyArray<string>>) => (text: string) => {
  const replaced = runAt(parts, stateOf(text), 0)
  return replaced === Fail ? text : replaced.join("")
}

/** `text` with its character references replaced. */
const decode = /*#__PURE__*/ replacing(
  /*#__PURE__*/ Parser.repeat(
    /*#__PURE__*/ Parser.alt(/*#__PURE__*/ Token.takeTill("&", { min: 1 }), entity, Token.any)
  )
)

const replaceAll = /*#__PURE__*/ replacing(
  /*#__PURE__*/ Parser.repeat(
    /*#__PURE__*/ Parser.alt(/*#__PURE__*/ Token.takeTill("\\&", { min: 1 }), escaped, entity, Token.any)
  )
)

/** `text` with its backslash escapes and character references replaced. */
export const unescape = (text: string): string => (text.includes("\\") || text.includes("&") ? replaceAll(text) : text)

// ---- links --------------------------------------------------------------------

const anyEscape = /*#__PURE__*/ Parser.preceded(/*#__PURE__*/ Token.literal("\\"), /*#__PURE__*/ Token.noneOf("\n"))
const backslash = /*#__PURE__*/ Token.literal("\\")

/** The source between `open` and `close`, in which `\` escapes and nothing in `stops` appears. */
const enclosed = (open: string, close: string, stops: string) =>
  Parser.delimited(
    Token.literal(open),
    Parser.taken(Parser.repeat(Parser.alt(Token.takeTill(`\\${stops}`, { min: 1 }), escaped, backslash))),
    Token.literal(close)
  )

const pointyDestination = /*#__PURE__*/ Parser.delimited(
  /*#__PURE__*/ Token.literal("<"),
  /*#__PURE__*/ Parser.taken(
    /*#__PURE__*/ Parser.repeat(/*#__PURE__*/ Parser.alt(/*#__PURE__*/ Token.takeTill("\\<>\n", { min: 1 }), anyEscape))
  ),
  /*#__PURE__*/ Token.literal(">")
)

/** How deep parentheses nest in a destination. A limit, as in cmark, keeps `[a](b[a](b…` linear. */
const maxParentheses = 32

const bareDestination = /*#__PURE__*/ Parser.make<string>((state) => {
  const { end, input, pos: start } = state
  let depth = 0
  let pos = start
  for (; pos < end; pos++) {
    const c = input.charCodeAt(pos)
    if (c <= 0x20 || c === 0x7f) break
    if (c === 0x5c && pos + 1 < end && C.isAsciiPunctuation(input.charCodeAt(pos + 1))) pos++
    else if (c === 0x28 && ++depth > maxParentheses) return state.backtrack("Verify")
    else if (c === 0x29 && --depth < 0) break
  }
  if (depth > 0 || (pos === start && input.charCodeAt(pos) !== 0x29)) return state.backtrack("Verify")
  state.pos = pos
  return input.slice(start, pos)
}, "link destination")

const destination = /*#__PURE__*/ Parser.alt(
  pointyDestination,
  /*#__PURE__*/ Parser.preceded(/*#__PURE__*/ Parser.not(/*#__PURE__*/ Token.literal("<")), bareDestination)
).pipe(/*#__PURE__*/ Parser.map(unescape))

const title = /*#__PURE__*/ Parser.alt(
  /*#__PURE__*/ enclosed('"', '"', '"'),
  /*#__PURE__*/ enclosed("'", "'", "'"),
  /*#__PURE__*/ enclosed("(", ")", "()")
).pipe(/*#__PURE__*/ Parser.map(unescape))

const spacedTitle = /*#__PURE__*/ Parser.preceded(spaces1, title)

export interface Target {
  readonly url: string
  readonly title: Option.Option<string>
}

/** What follows the text of an inline link: `(url "title")`. */
export const inlineTarget: Parser.Parser<Target> = /*#__PURE__*/ Parser.delimited(
  /*#__PURE__*/ Parser.seq(/*#__PURE__*/ Token.literal("("), spaces0),
  /*#__PURE__*/ Parser.struct({ url: destination, title: /*#__PURE__*/ Parser.opt(spacedTitle) }),
  /*#__PURE__*/ Parser.seq(spaces0, /*#__PURE__*/ Token.literal(")"))
)

/** The longest a label may be. */
export const maxLabel = 999

/** `[label]`, as the source of the label. */
export const label: Parser.Parser<string> = /*#__PURE__*/ enclosed("[", "]", "[]").pipe(
  /*#__PURE__*/ Parser.filter((text) => text.length <= maxLabel && /[^ \t\n]/.test(text))
)

// Upper case merges a dotless i with `I`, which case folding doesn't
const upperCase = (text: string): string =>
  text.includes("ı") ? text.replace(/[^ı]+/g, (part) => part.toUpperCase()) : text.toUpperCase()

/** What labels are compared by: case folded, with runs of white space as one space. */
export const normalizeLabel = (text: string): string =>
  upperCase(
    text
      .trim()
      .replace(/[ \t\n]+/g, " ")
      .toLowerCase()
  )

/** The `identifier` of a node with a label, which equal labels share. */
export const identifierOf = (text: string): string => normalizeLabel(text).toLowerCase()

const lineEnd = /*#__PURE__*/ Parser.seq(
  blanks0,
  /*#__PURE__*/ Parser.alt(/*#__PURE__*/ Token.literal("\n"), Parser.eof)
)

export interface Definition extends Target {
  readonly label: string
  /** Where it ends, before the line ending. */
  readonly end: number
}

const definitionColon = /*#__PURE__*/ Parser.seq(/*#__PURE__*/ Token.literal(":"), spaces0)
const definitionUrl = /*#__PURE__*/ Parser.preceded(/*#__PURE__*/ Parser.not(Parser.eof), destination)
const definitionTitle = /*#__PURE__*/ Parser.opt(
  /*#__PURE__*/ Parser.terminated(/*#__PURE__*/ Parser.struct({ title: spacedTitle, end: Parser.location }), lineEnd)
)

/** A link reference definition, `[label]: url "title"`, with its line ending. */
export const definition: Parser.Parser<Definition> = /*#__PURE__*/ Parser.gen(function* () {
  const name = yield* label
  yield* definitionColon
  const url = yield* definitionUrl
  const plain = yield* Parser.location
  const titled = yield* definitionTitle
  if (Option.isSome(titled)) return { label: name, url, title: Option.some(titled.value.title), end: titled.value.end }
  yield* lineEnd
  return { label: name, url, title: Option.none(), end: plain }
})

// ---- autolinks and raw HTML ----------------------------------------------------

const uri = /*#__PURE__*/ Parser.taken(
  /*#__PURE__*/ Parser.seq(
    /*#__PURE__*/ Token.oneOf(Ascii.isAlpha),
    /*#__PURE__*/ Token.takeWhile([Ascii.isAlphanumeric, "+.-"], { min: 1, max: 31 }),
    /*#__PURE__*/ Token.literal(":"),
    /*#__PURE__*/ Token.takeTill([/*#__PURE__*/ Token.range("\0", " "), "<>\x7f"])
  )
)

const hostLabel = /*#__PURE__*/ Token.takeWhile([Ascii.isAlphanumeric, "-"], { min: 1, max: 63 }).pipe(
  /*#__PURE__*/ Parser.filter((text) => !text.startsWith("-") && !text.endsWith("-"))
)

const email = /*#__PURE__*/ Parser.taken(
  /*#__PURE__*/ Parser.seq(
    /*#__PURE__*/ Token.takeWhile([Ascii.isAlphanumeric, ".!#$%&'*+/=?^_`{|}~-"], { min: 1 }),
    /*#__PURE__*/ Token.literal("@"),
    /*#__PURE__*/ Parser.separated(hostLabel, /*#__PURE__*/ Token.literal("."), { min: 1 })
  )
)

export interface Autolink {
  readonly text: string
  readonly url: string
}

/** `<https://…>` or `<someone@example.com>`. */
export const autolink: Parser.Parser<Autolink> = /*#__PURE__*/ Parser.delimited(
  /*#__PURE__*/ Token.literal("<"),
  /*#__PURE__*/ Parser.alt(
    /*#__PURE__*/ uri.pipe(
      /*#__PURE__*/ Parser.map(decode),
      /*#__PURE__*/ Parser.map((text) => ({ text, url: text }))
    ),
    /*#__PURE__*/ email.pipe(/*#__PURE__*/ Parser.map((text) => ({ text, url: `mailto:${text}` })))
  ),
  /*#__PURE__*/ Token.literal(">")
)

const tagName = /*#__PURE__*/ Parser.seq(
  /*#__PURE__*/ Token.oneOf(Ascii.isAlpha),
  /*#__PURE__*/ Token.takeWhile([Ascii.isAlphanumeric, "-"])
)

const quoted = (quote: string) => Parser.delimited(Token.literal(quote), Token.takeTill(quote), Token.literal(quote))

const attributeValue = /*#__PURE__*/ Parser.alt(
  /*#__PURE__*/ quoted('"'),
  /*#__PURE__*/ quoted("'"),
  /*#__PURE__*/ Token.takeTill(" \t\n\"'=<>`", { min: 1 })
)

const attribute = /*#__PURE__*/ Parser.seq(
  spaces1,
  /*#__PURE__*/ Token.oneOf([Ascii.isAlpha, "_:"]),
  /*#__PURE__*/ Token.takeWhile([Ascii.isAlphanumeric, "_.:-"]),
  /*#__PURE__*/ Parser.opt(/*#__PURE__*/ Parser.seq(spaces0, /*#__PURE__*/ Token.literal("="), spaces0, attributeValue))
)

const openTag = /*#__PURE__*/ Parser.seq(
  /*#__PURE__*/ Token.literal("<"),
  tagName,
  /*#__PURE__*/ Parser.repeat(attribute),
  spaces0,
  /*#__PURE__*/ Parser.opt(/*#__PURE__*/ Token.literal("/")),
  /*#__PURE__*/ Token.literal(">")
)

const closingTag = /*#__PURE__*/ Parser.seq(
  /*#__PURE__*/ Token.literal("</"),
  tagName,
  spaces0,
  /*#__PURE__*/ Token.literal(">")
)

/** An open or closing tag. */
export const htmlTag: Parser.Parser<void> = /*#__PURE__*/ Parser.asVoid(/*#__PURE__*/ Parser.alt(openTag, closingTag))

/**
 * How raw HTML that isn't a tag opens, and what closes it: a comment, a
 * processing instruction, `CDATA` and a declaration. Each is also an HTML
 * block's start and end condition.
 */
export const htmlSpans: ReadonlyArray<{
  readonly open: Parser.Parser<unknown>
  readonly close: string
  /** `close`, as what the last line of a block contains. */
  readonly closeLine: RegExp
}> = [
  { open: /*#__PURE__*/ Token.literal("<!--"), close: "-->", closeLine: /-->/ },
  { open: /*#__PURE__*/ Token.literal("<?"), close: "?>", closeLine: /\?>/ },
  { open: /*#__PURE__*/ Token.literal("<![CDATA["), close: "]]>", closeLine: /\]\]>/ },
  {
    open: /*#__PURE__*/ Parser.seq(/*#__PURE__*/ Token.literal("<!"), /*#__PURE__*/ Token.oneOf(Ascii.isAlpha)),
    close: ">",
    closeLine: />/
  }
]

// ---- the starts of blocks --------------------------------------------------------

const atLineEnd = /*#__PURE__*/ Parser.peek(/*#__PURE__*/ Parser.alt(/*#__PURE__*/ Token.oneOf(" \t\r\n"), Parser.eof))

/** The `#`s of an ATX heading, as how many. */
export const atxMarker: Parser.Parser<number> = /*#__PURE__*/ Parser.terminated(
  /*#__PURE__*/ Token.takeWhile("#", { min: 1, max: 6 }),
  atLineEnd
).pipe(/*#__PURE__*/ Parser.map((marker) => marker.length))

/** The opening of a code fence, as its length. The info string after a backtick fence has no backticks. */
export const fence: Parser.Parser<number> = /*#__PURE__*/ Parser.alt(
  /*#__PURE__*/ Parser.terminated(
    /*#__PURE__*/ Token.takeWhile("`", { min: 3 }),
    /*#__PURE__*/ Parser.peek(
      /*#__PURE__*/ Parser.seq(
        /*#__PURE__*/ Token.takeTill("`\r\n"),
        /*#__PURE__*/ Parser.not(/*#__PURE__*/ Token.literal("`"))
      )
    )
  ),
  /*#__PURE__*/ Token.takeWhile("~", { min: 3 })
).pipe(/*#__PURE__*/ Parser.map((marker) => marker.length))

export interface ListMarker {
  /** The bullet, or the delimiter after the number: items with different ones are in different lists. */
  readonly delimiter: string
  readonly start: Option.Option<number>
}

/** `-`, `+` or `*`, or up to nine digits and `.` or `)`. */
export const listMarker: Parser.Parser<ListMarker> = /*#__PURE__*/ Parser.terminated(
  /*#__PURE__*/ Parser.alt(
    /*#__PURE__*/ Parser.struct({
      start: /*#__PURE__*/ Parser.succeed(/*#__PURE__*/ Option.none<number>()),
      delimiter: /*#__PURE__*/ Token.oneOf("-+*")
    }),
    /*#__PURE__*/ Parser.struct({
      start: /*#__PURE__*/ Token.takeWhile(Ascii.isDigit, { min: 1, max: 9 }).pipe(
        /*#__PURE__*/ Parser.map((digits) => Option.some(Number.parseInt(digits, 10)))
      ),
      delimiter: /*#__PURE__*/ Token.oneOf(".)")
    })
  ),
  atLineEnd
)

/** `[^label]:`, as the label. */
export const footnoteMarker: Parser.Parser<string> = /*#__PURE__*/ Parser.delimited(
  /*#__PURE__*/ Token.literal("[^"),
  /*#__PURE__*/ Token.takeTill("] \t\r\n", { min: 1, max: maxLabel }),
  /*#__PURE__*/ Token.literal("]:")
)

/** The names of the tags that start an HTML block whose text is raw, up to the closing tag. */
const rawTags = ["script", "pre", "style", "textarea"]

/** An HTML block's first tag up to its name, as that name in lower case. */
export const blockTag: Parser.Parser<{ readonly closing: boolean; readonly name: string }> =
  /*#__PURE__*/ Parser.struct({
    closing: /*#__PURE__*/ Parser.alt(
      /*#__PURE__*/ Token.literal("</").pipe(/*#__PURE__*/ Parser.as(true)),
      /*#__PURE__*/ Token.literal("<").pipe(/*#__PURE__*/ Parser.as(false))
    ),
    name: /*#__PURE__*/ Token.takeWhile(Ascii.isAlphanumeric, { min: 1, max: 16 }).pipe(
      /*#__PURE__*/ Parser.map((name) => name.toLowerCase())
    )
  }).pipe(
    /*#__PURE__*/ Parser.zipLeft(
      /*#__PURE__*/ Parser.peek(
        /*#__PURE__*/ Parser.alt(/*#__PURE__*/ Token.oneOf(" \t\r\n>"), /*#__PURE__*/ Token.literal("/>"), Parser.eof)
      )
    )
  )

export const isRawTag = (name: string): boolean => Arr.contains(rawTags, name)

/** The tags that start an HTML block which ends at a blank line, even in the middle of a paragraph. */
export const isBlockTag = (name: string): boolean => (blockTags ??= new Set(blockTagNames.split(" "))).has(name)
let blockTags: ReadonlySet<string> | undefined
const blockTagNames =
  "address article aside base basefont blockquote body caption center col colgroup dd details dialog dir div dl dt fieldset figcaption figure footer form frame frameset h1 h2 h3 h4 h5 h6 head header hr html iframe legend li link main menu menuitem nav noframes ol optgroup option p param search section summary table tbody td tfoot th thead title tr track ul"

/** One cell of a table's delimiter row, `:--:`, as its alignment. */
const delimiterCell = /*#__PURE__*/ Parser.delimited(
  blanks0,
  /*#__PURE__*/ Parser.seqWith(
    [
      /*#__PURE__*/ Parser.opt(/*#__PURE__*/ Token.literal(":")),
      /*#__PURE__*/ Token.takeWhile("-", { min: 1 }),
      /*#__PURE__*/ Parser.opt(/*#__PURE__*/ Token.literal(":"))
    ],
    (left, _, right): Option.Option<"left" | "center" | "right"> =>
      Option.isSome(left)
        ? Option.some(Option.isSome(right) ? "center" : "left")
        : Option.map(right, () => "right" as const)
  ),
  blanks0
)

const pipe = /*#__PURE__*/ Token.literal("|")

/** A table's delimiter row, `| :-- | --: |`, as the alignment of each column. */
export const delimiterRow: Parser.Parser<ReadonlyArray<Option.Option<"left" | "center" | "right">>> =
  /*#__PURE__*/ Parser.delimited(
    /*#__PURE__*/ Parser.opt(pipe),
    /*#__PURE__*/ Parser.separated(delimiterCell, pipe, { min: 1 }),
    /*#__PURE__*/ Parser.seq(
      /*#__PURE__*/ Parser.opt(pipe),
      blanks0,
      /*#__PURE__*/ Parser.alt(/*#__PURE__*/ Parser.peek(/*#__PURE__*/ Token.oneOf("\r\n")), Parser.eof)
    )
  )

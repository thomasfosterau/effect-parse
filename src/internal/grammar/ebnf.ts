/** Writes a description as EBNF, in the notation of the XML specification or of ISO/IEC 14977. */
import * as Array from "effect/Array"
import * as Option from "effect/Option"
import type { Description, Repeat, Term, Token } from "../../Grammar.js"
import type { Input } from "../../Input.js"
import { describeLiteral } from "../tokens.js"
import type { Ranges } from "./charset.js"
import {
  classText,
  codesOf,
  hex,
  isPrintable,
  onlyCode,
  opaqueText,
  restrictionText,
  size,
  timesText,
  tokenText
} from "./print.js"
import { uniquely } from "./rules.js"

/** How tightly a piece of text holds together: what must be bracketed inside what. */
const Choice = 0
const Sequence = 1
const Atom = 2

interface Text {
  readonly text: string
  readonly binds: 0 | 1 | 2
}

const atom = (text: string): Text => ({ text, binds: Atom })

/** What differs between the notations. */
interface Dialect {
  readonly comma: string
  readonly define: string
  readonly end: string
  /** What the notation has no way to say. */
  readonly note: (text: string) => string
  readonly code: (code: number) => string
  readonly set: (ranges: Ranges, description: string) => Text
  readonly any: string
  readonly caseless: (codes: ReadonlyArray<number>) => Text | undefined
  readonly optional: (t: Text) => Text
  readonly many: (t: Text) => Text
  readonly some: (t: Text) => Text
  /** `count` copies of `t`, or `undefined` when they must be written out. */
  readonly times: (t: Text, count: number) => Text | undefined
  readonly name: (name: string) => string
}

const sequence = (comma: string, parts: ReadonlyArray<Text>): Text =>
  parts.length === 1 && parts[0] !== undefined
    ? parts[0]
    : { text: parts.map((part) => within(part, Sequence)).join(comma), binds: Sequence }

/** `t`, in parentheses unless it holds together at least as tightly as `binds`. */
const within = (text: Text, binds: number): string => (text.binds >= binds ? text.text : `(${text.text})`)

/** Whether a code can be written inside quotes. */
const isQuotable = (code: number): boolean => isPrintable(code) || code === 0x20

/** Codes as quoted text, with those that can't be quoted apart. A run is in the quotes it doesn't hold. */
const quoted = (codes: ReadonlyArray<number>, dialect: Pick<Dialect, "code" | "comma">): Text => {
  const parts: Array<Text> = []
  let run = ""
  const flush = () => {
    if (run === "") return
    const quote = run.includes('"') ? "'" : '"'
    parts.push(atom(`${quote}${run}${quote}`))
    run = ""
  }
  for (const code of codes) {
    const char = String.fromCodePoint(code)
    if (isQuotable(code)) {
      if ((char === '"' && run.includes("'")) || (char === "'" && run.includes('"'))) flush()
      run += char
    } else {
      flush()
      parts.push(atom(dialect.code(code)))
    }
  }
  flush()
  return sequence(dialect.comma, parts)
}

const isLetter = (code: number): boolean => (code >= 65 && code <= 90) || (code >= 97 && code <= 122)

const w3cNote = (text: string): string => `/* ${text.replaceAll("*/", "* /")} */`

const w3c: Dialect = {
  comma: " ",
  define: "::=",
  end: "",
  note: w3cNote,
  code: hex,
  any: "[#x0-#x10FFFF]",
  set: (ranges, description) => atom(classText(ranges) ?? w3cNote(description)),
  caseless: (codes) =>
    sequence(
      " ",
      codes.map((code) =>
        isLetter(code)
          ? atom(`[${String.fromCharCode(code & ~32)}${String.fromCharCode(code | 32)}]`)
          : quoted([code], w3c)
      )
    ),
  optional: (text) => atom(`${within(text, Atom)}?`),
  many: (text) => atom(`${within(text, Atom)}*`),
  some: (text) => atom(`${within(text, Atom)}+`),
  times: () => undefined,
  name: (name) => {
    const word = name.replace(/[^\p{L}\p{N}_.-]+/gu, "_")
    return /^[\p{L}_]/u.test(word) ? word : `_${word}`
  }
}

const isoNote = (text: string): string => `? ${text.replaceAll("?", "U+003F")} ?`

const isoCode = (code: number): string => isoNote(`U+${code.toString(16).toUpperCase().padStart(4, "0")}`)

/** How many characters of a set the ISO notation, which has no sets, lists. */
const maxListed = 4

const iso: Dialect = {
  comma: ", ",
  define: "=",
  end: " ;",
  note: isoNote,
  code: isoCode,
  any: "? any token ?",
  set: (ranges, description) => {
    const codes = size(ranges) > maxListed ? [] : ranges.flatMap(([from, to]) => Array.range(from, to))
    if (Array.isArrayEmpty(codes) || !codes.every(isPrintable)) return atom(isoNote(classText(ranges) ?? description))
    const chars = codes.map((code) => quoted([code], iso).text)
    return { text: chars.join(" | "), binds: chars.length === 1 ? Atom : Choice }
  },
  caseless: () => undefined,
  optional: (text) => atom(`[${text.text}]`),
  many: (text) => atom(`{${text.text}}`),
  some: (text) => sequence(", ", [text, atom(`{${text.text}}`)]),
  times: (text, count) => atom(`${count} * ${within(text, Atom)}`),
  name: (name) => {
    // Its names are letters, digits and spaces
    const words = name.replace(/[^\p{L}\p{N}]+/gu, " ").trim()
    return /^\p{L}/u.test(words) ? words : `rule ${words}`.trim()
  }
}

/** How long written-out repetitions may get. */
const maxWritten = 120

class Writer {
  constructor(
    private readonly dialect: Dialect,
    private readonly names: ReadonlyMap<string, string>
  ) {}

  private note(text: string): Text {
    return atom(this.dialect.note(text))
  }

  nameOf(name: string): string {
    return this.names.get(name) ?? name
  }

  write(term: Term): Text {
    const { dialect } = this
    switch (term._tag) {
      case "Seq":
        return Array.isReadonlyArrayEmpty(term.terms)
          ? this.note("nothing")
          : sequence(
              dialect.comma,
              term.terms.map((target) => this.write(target))
            )
      case "Alt":
        return Array.isReadonlyArrayEmpty(term.terms)
          ? this.note("never matches")
          : { text: term.terms.map((target) => this.write(target).text).join(" | "), binds: Choice }
      case "Optional":
        return dialect.optional(this.write(term.term))
      case "Repeat":
        return this.repeat(term)
      case "Restricted":
        return {
          text: `${within(this.write(term.term), Sequence)}${dialect.comma}${dialect.note(restrictionText(term))}`,
          binds: Sequence
        }
      case "Lookahead":
        return this.note(`${term.negated ? "not " : ""}followed by ${this.write(term.term).text}`)
      case "NonTerminal":
        return atom(this.nameOf(term.name))
      case "Opaque":
        return this.note(opaqueText(term, (target) => this.write(target).text))
      case "Terminal":
        return this.token(term.token)
    }
  }

  private token(token: Token): Text {
    switch (token._tag) {
      case "Literal":
        return this.literal(token.value, token.caseless)
      case "Any":
        return atom(this.dialect.any)
      case "Set": {
        const ranges = Option.getOrUndefined(token.ranges)
        if (ranges === undefined) return this.note(token.description)
        const code = onlyCode(ranges)
        return code === undefined ? this.dialect.set(ranges, token.description) : quoted([code], this.dialect)
      }
      default:
        return this.note(tokenText(token))
    }
  }

  private literal(value: Input, caseless: boolean): Text {
    const codes = codesOf(value)
    if (codes === undefined) return this.note(describeLiteral(value))
    if (!caseless || !codes.some(isLetter)) return quoted(codes, this.dialect)
    return this.dialect.caseless(codes) ?? this.note(`${describeLiteral(value)} in any case`)
  }

  private repeat({ max, min, separator, term }: Repeat): Text {
    const item = this.write(term)
    if (Option.isNone(separator)) return this.times(item, min, max)
    const next = sequence(this.dialect.comma, [this.write(separator.value), item])
    const rest = this.times(next, Math.max(min - 1, 0), max - 1)
    const list = rest.text === "" ? item : sequence(this.dialect.comma, [item, rest])
    return min === 0 ? this.dialect.optional(list) : list
  }

  /** `item`, `min` to `max` times. */
  private times(item: Text, min: number, max: number): Text {
    const { dialect } = this
    if (max === Infinity && min === 0) return dialect.many(item)
    if (max === Infinity && min === 1) return dialect.some(item)
    const fixed = this.exactly(item, min)
    const more = max === Infinity ? [dialect.many(item)] : this.upTo(item, max - min)
    return fixed === undefined || more === undefined
      ? this.counted(item, min, max)
      : sequence(dialect.comma, [...fixed, ...more])
  }

  /** `item`, `count` times, or `undefined` when that is too long to write out. */
  private exactly(item: Text, count: number): ReadonlyArray<Text> | undefined {
    if (count === 0) return []
    if (count === 1) return [item]
    const counted = this.dialect.times(item, count)
    if (counted !== undefined) return [counted]
    return count * item.text.length > maxWritten ? undefined : Array.makeBy(count, () => item)
  }

  /** `item`, up to `count` times: `(a (a a?)?)?`, or `undefined` when that is too long to write out. */
  private upTo(item: Text, count: number): ReadonlyArray<Text> | undefined {
    const { dialect } = this
    if (count <= 0) return []
    const optional = dialect.optional(item)
    const counted = count === 1 ? optional : dialect.times(optional, count)
    if (counted !== undefined) return [counted]
    if (count * item.text.length > maxWritten) return undefined
    let nested = optional
    for (let index = 1; index < count; index++) nested = dialect.optional(sequence(dialect.comma, [item, nested]))
    return [nested]
  }

  /** A repetition too long to write out, with how many times it goes in words. */
  private counted(item: Text, min: number, max: number): Text {
    const { dialect } = this
    const some = min === 0 ? dialect.many(item) : dialect.some(item)
    return sequence(dialect.comma, [some, this.note(timesText(min, max))])
  }
}

/** The width a rule may have before its alternatives go on lines of their own. */
const maxWidth = 100

export const render = ({ rules }: Description, dialectName: "w3c" | "iso"): string => {
  const dialect = dialectName === "iso" ? iso : w3c
  const unique = uniquely(dialectName === "iso" ? " " : "_")
  const writer = new Writer(dialect, new Map(rules.map(({ name }) => [name, unique(dialect.name(name))])))
  const width = Math.max(...rules.map(({ name }) => writer.nameOf(name).length))
  return rules
    .map(({ name, term }) => {
      const head = `${writer.nameOf(name).padEnd(width)} ${dialect.define} `
      const { text } = writer.write(term)
      if (term._tag !== "Alt" || head.length + text.length <= maxWidth) return head + text + dialect.end
      const bar = `\n${" ".repeat(head.length - 2)}| `
      return head + term.terms.map((target) => writer.write(target).text).join(bar) + dialect.end
    })
    .join("\n")
}

/** Tokens in writing, for the EBNF and the railroad diagrams. */
import * as Array from "effect/Array"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import type { Term, Token } from "../../Grammar.js"
import type { Input } from "../../Input.js"
import { describeLiteral } from "../tokens.js"
import type { Ranges } from "./charset.js"
import { complement, maxCodePoint } from "./charset.js"

/** Whether a code can be written as itself: ASCII that prints, or a letter past it. */
export const isPrintable = (code: number): boolean =>
  (code > 0x20 && code < 0x7f) || (code > 0xa0 && /^[\p{L}\p{N}\p{S}\p{P}]$/u.test(String.fromCodePoint(code)))

/** A code as the W3C notation writes one: `#xA`. */
export const hex = (code: number): string => `#x${code.toString(16).toUpperCase()}`

/** A code inside `[…]`, where some characters mean something else. */
const inClass = (code: number): string => {
  const char = String.fromCodePoint(code)
  return isPrintable(code) && !"[]^-\\#".includes(char) ? char : hex(code)
}

const maxRanges = 16

const dash = 0x2d

/** Ranges as the inside of a `[…]`. A `-` on its own goes last, where it is only itself. */
const rangesText = (ranges: Ranges): string => {
  const dashed = ranges.some(([from, to]) => from === dash && to === dash)
  let text = ""
  const write = (code: number) => {
    // A hexadecimal digit after `#x9` would be read as part of it
    const joins = /#x[0-9A-F]+$/.test(text) && /^[0-9A-Fa-f]$/.test(String.fromCodePoint(code))
    text += joins ? hex(code) : inClass(code)
  }
  for (const [from, to] of ranges) {
    if (from === dash && to === dash) continue
    write(from)
    if (to > from + 1) text += "-"
    if (to > from) write(to)
  }
  return dashed ? `${text}-` : text
}

/** `[a-z]`, or `[^a-z]` when what is left out is fewer ranges. `undefined` when it would be too long to read. */
export const classText = (ranges: Ranges): string | undefined => {
  const others = complement(ranges)
  const negate = ranges[ranges.length - 1]?.[1] === maxCodePoint && !Array.isReadonlyArrayEmpty(others)
  const shown = negate ? others : ranges
  return shown.length > maxRanges ? undefined : `[${negate ? "^" : ""}${rangesText(shown)}]`
}

/** The one code in a set, if it has only one. */
export const onlyCode = (ranges: Ranges): number | undefined => {
  const first = ranges[0]
  return ranges.length === 1 && first !== undefined && first[0] === first[1] ? first[0] : undefined
}

/** How many codes `ranges` holds. */
export const size = (ranges: Ranges): number => ranges.reduce((total, [from, to]) => total + to - from + 1, 0)

/** A literal's code points or bytes, or `undefined` for one made of other tokens. */
export const codesOf = (value: Input): ReadonlyArray<number> | undefined =>
  Predicate.isString(value)
    ? globalThis.Array.from(value, (character) => character.codePointAt(0) ?? 0)
    : value instanceof Uint8Array
      ? globalThis.Array.from(value)
      : undefined

/** `text up to "a" or "b"`. */
export const untilText = (stops: ReadonlyArray<Input>): string =>
  `text up to ${stops.map(describeLiteral).join(" or ")}`

/** A token in words, for where a notation has nothing for it. */
export const tokenText = (token: Exclude<Token, { readonly _tag: "Literal" }>): string => {
  switch (token._tag) {
    case "Any":
      return "any token"
    case "Set":
      return Option.getOrUndefined(Option.flatMapNullishOr(token.ranges, classText)) ?? token.description
    case "Until":
      return untilText(token.stops)
    case "Special":
      return token.description
  }
}

/** `n times`, `m or more times` or `m to n times`. */
export const timesText = (min: number, max: number): string =>
  min === max ? `${min} times` : max === Infinity ? `${min} or more times` : `${min} to ${max} times`

/** What an opaque term says of itself. `write` writes the terms it is known to run. */
export const opaqueText = (term: Extract<Term, { readonly _tag: "Opaque" }>, write: (t: Term) => string): string => {
  const what = Option.getOrElse(term.description, () => "not described")
  return Array.isReadonlyArrayEmpty(term.terms) ? what : `${what}, of: ${term.terms.map(write).join("; ")}`
}

/** What a restricted term says of its restriction. */
export const restrictionText = (term: Extract<Term, { readonly _tag: "Restricted" }>): string =>
  Option.match(term.description, { onNone: () => "only some", onSome: (description) => `only ${description}` })

/** Input generators shared by the differential test suites. */
import * as Formatter from "effect/Formatter"
import * as Match from "effect/Match"
import * as Schema from "effect/Schema"

import { at as arrayAt } from "../src/internal/array.js"
/** A deterministic PRNG (mulberry32). */
export const rng = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let product = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  product = (product + Math.imul(product ^ (product >>> 7), 61 | product)) ^ product
  return ((product ^ (product >>> 14)) >>> 0) / 4294967296
}

type EditOp = "delete" | "insert" | "replace" | "truncate"

const editOps: ReadonlyArray<EditOp> = ["delete", "insert", "replace", "truncate"]

/** Applies one single-character edit at `at` (from `0` to `doc.length`). */
const edit = (doc: string, op: EditOp, at: number, character: string): string =>
  Match.value(op).pipe(
    Match.when("delete", () => doc.slice(0, at) + doc.slice(at + 1)),
    Match.when("insert", () => doc.slice(0, at) + character + doc.slice(at)),
    Match.when("replace", () => doc.slice(0, at) + character + doc.slice(at + 1)),
    Match.orElse(() => doc.slice(0, at))
  )

/** Random mutations of a valid input: deletions, insertions, replacements and truncations. */
export const mutations = (doc: string, alphabet: string, count: number, seed: number): Array<string> => {
  const random = rng(seed)
  const chars = Array.from(alphabet)
  return Array.from({ length: count }, (_, position) =>
    edit(
      doc,
      arrayAt(editOps, position % 4),
      Math.floor(random() * (doc.length + 1)),
      arrayAt(chars, Math.floor(random() * chars.length))
    )
  )
}

const index = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1 << 16 }))

/**
 * A generated edit, for property tests: its position and character are
 * indices, taken modulo the document's length and the alphabet's.
 */
const Edit = Schema.Struct({ op: Schema.Literals(editOps), at: index, char: index })

/** Up to three generated edits. */
const Edits = Schema.Array(Edit).check(Schema.isMaxLength(3))
type Edits = typeof Edits.Type

/** Applies generated edits in turn, with characters from `alphabet`. */
const applyEdits = (doc: string, edits: Edits, alphabet: string): string => {
  const chars = Array.from(alphabet)
  return edits.reduce(
    (accumulated, entry) =>
      edit(accumulated, entry.op, entry.at % (accumulated.length + 1), arrayAt(chars, entry.char % chars.length)),
    doc
  )
}

/** A generated JSON document: a JSON value written with or without indentation, then edited. */
export const JsonDocument = Schema.Struct({ value: Schema.Json, space: Schema.Literals([0, 2]), edits: Edits })
export type JsonDocument = typeof JsonDocument.Type

/** The text of a generated JSON document, with edit characters from `alphabet`. */
export const jsonText = (doc: JsonDocument, alphabet: string): string =>
  applyEdits(Formatter.formatJson(doc.value, { space: doc.space }), doc.edits, alphabet)

/** Every string over `alphabet` up to length `max`. */
export const allStrings = (alphabet: ReadonlyArray<string>, max: number): Array<string> => {
  const layers = (layer: Array<string>, count: number): Array<string> =>
    count > max
      ? []
      : [
          ...layer,
          ...layers(
            layer.flatMap((text) => alphabet.map((character) => text + character)),
            count + 1
          )
        ]
  return layers([""], 0)
}

export const randomJson = (random: () => number, depth = 0): string => {
  const ws = () => [" ", "", "\n  ", "\t", ""][Math.floor(random() * 5)]
  const pick = random()
  if (depth > 3 || pick < 0.45) {
    const atoms = [
      () => String(Math.floor(random() * 2000) - 1000),
      () => (random() * 100).toFixed(3),
      () => `${Math.floor(random() * 9)}e${Math.floor(random() * 20) - 10}`,
      () => "-0.5E+3",
      () => "true",
      () => "false",
      () => "null",
      () => Formatter.formatJson(["abc", "é", "😀 x", '"q"', "\\", "\n\t", "\u0001", ""][Math.floor(random() * 8)]),
      () => '"\\u00e9\\ud83d\\ude00\\/\\b"'
    ]
    return arrayAt(atoms, Math.floor(random() * atoms.length))()
  }
  const whole = Math.floor(random() * 4)
  if (pick < 0.75) {
    return `[${ws()}${Array.from({ length: whole }, () => randomJson(random, depth + 1)).join(`${ws()},${ws()}`)}${ws()}]`
  }
  const members = Array.from(
    { length: whole },
    (_, position) => `${Formatter.formatJson(`k${position}é`)}${ws()}:${ws()}${randomJson(random, depth + 1)}`
  )
  return `{${ws()}${members.join(`${ws()},${ws()}`)}${ws()}}`
}

import type { Json } from "../../../examples/json.ts"

/** Parses a JSON document, or throws. */
export type ParseJson = (text: string) => Json

/**
 * A JSON string token with its quotes, for the libraries that match tokens
 * with regular expressions: any character from the space up but `"` and `\`,
 * or an escape.
 */
export const stringToken = /"(?:[ !#-[\]-\uffff]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/

/** A JSON number token. */
export const numberToken = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/

/** What the character after a backslash stands for; `u` is handled apart. */
export const escapes: ReadonlyMap<string, string> = new Map([
  ['"', '"'],
  ["\\", "\\"],
  ["/", "/"],
  ["b", "\b"],
  ["f", "\f"],
  ["n", "\n"],
  ["r", "\r"],
  ["t", "\t"]
])

/** The value of a string token. */
export const unquote = (token: string): string => {
  const body = token.slice(1, -1)
  return body.includes("\\")
    ? body.replace(
        /\\(u.{4}|.)/g,
        (_, escape: string) => escapes.get(escape) ?? String.fromCharCode(parseInt(escape.slice(1), 16))
      )
    : body
}

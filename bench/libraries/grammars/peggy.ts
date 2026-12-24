/** Peggy: a grammar compiled to a parser, after the project's own JSON example. */
import peggy from "peggy"
import type { Json } from "../../../examples/json.ts"
import type { ParseJson } from "./shared.ts"

const parser = peggy.generate(String.raw`
json = ws @value ws

value = false / null / true / object / array / number / string

false = "false" { return false }
null = "null" { return null }
true = "true" { return true }

object
  = beginObject members:member|.., valueSeparator| endObject {
      const object = {}
      for (const [name, value] of members) object[name] = value
      return object
    }

member = @string nameSeparator @value

array = beginArray @value|.., valueSeparator| endArray

number "number"
  = "-"? ("0" / [1-9] [0-9]*) ("." [0-9]+)? ([eE] [+-]? [0-9]+)? { return parseFloat(text()) }

string "string" = '"' chars:char* '"' { return chars.join("") }

char
  = [^\0-\x1F"\\]
  / "\\" @(
      '"'
      / "\\"
      / "/"
      / "b" { return "\b" }
      / "f" { return "\f" }
      / "n" { return "\n" }
      / "r" { return "\r" }
      / "t" { return "\t" }
      / "u" digits:$[0-9a-f]i|4| { return String.fromCharCode(parseInt(digits, 16)) }
    )

beginArray = ws "[" ws
beginObject = ws "{" ws
endArray = ws "]" ws
endObject = ws "}" ws
nameSeparator = ws ":" ws
valueSeparator = ws "," ws

ws "whitespace" = [ \t\n\r]*
`)

// SAFETY: the grammar's actions build only JSON values
export const parsePeggy: ParseJson = (text) => parser.parse(text) as Json

---
"@thomasfosterau/effect-parse": minor
---

Whitespace, comments, lexemes and indentation: the new `Lexer` module, after megaparsec's.

- `Lexer.space` makes a space consumer from whitespace, `Lexer.lineComment` and `Lexer.blockComment` (optionally nested); `Lexer.lexeme`, `Lexer.symbol` and `Lexer.signed` make tokens that skip the space after them.
- `Lexer.indentBlock` parses a header and the items indented below it, `Lexer.lineFold` a construct continued on indented lines, and `Lexer.nonIndented`, `Lexer.indentGuard` and `Lexer.column` cover other layout rules. They compile, stream and reparse like other parsers, count tabs by a configurable `tabWidth`, and fail with a typed `Lexer.IncorrectIndent` cause.

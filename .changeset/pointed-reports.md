---
"@thomasfosterau/effect-parse": minor
---

Point at more than the failure, and report many errors at once. `ParseError.message` is unchanged.

- `ParseError.contextFrames(error)` gives the `Parser.context` labels with the offset where each began.
- `ParseError.report` and `ParseError.renderReports` draw one or many errors of an input, with labels where each context began, notes, tab stops and a `style` hook for colour (plain text by default).
- `ParseError.toLspDiagnostic` converts an error to a Language Server Protocol diagnostic in UTF-8, UTF-16 or UTF-32 positions, from string or encoded byte input, and `Syntax.lspDiagnostics` converts all the errors of a syntax tree.
- `Input.Failure` takes the context frames as an optional last argument. A custom parser that rebuilds a failure should pass on `failure.contextFrames`, or its labels lose their positions.

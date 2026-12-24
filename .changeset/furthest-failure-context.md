---
"@thomasfosterau/effect-parse": patch
---

An error reported at the furthest failure now has the `Parser.context` labels of every failed parser around that failure. Labels were lost when backtracking swallowed the failure first, and labels of the final failure that had nothing to do with it could be shown instead. This changes `error.context`, `error.message` and `ParseError.contextFrames`, and the reports and diagnostics made from them, for such errors.

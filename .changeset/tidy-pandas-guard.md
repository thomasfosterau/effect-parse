---
"@thomasfosterau/effect-parse": minor
---

`ParserSchema.make` accepts the decoded type as a schema with `Options.type`. Its guard and checks then run on the type side, as they do for `fromSchema`: `Schema.is` answers by them, the parser's output is validated against them on decode, and encoding validates the value against them before `encode` sees it. Without `type` the decoded side remains an unchecked declaration, now documented as such on `make` and `Options`.

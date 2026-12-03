---
"@thomasfosterau/effect-parse": minor
---

`ParserSchema.toParser`, `toPrinter` and `fromSchema` throw a `ParserSchema.ParserSchemaError` (with the `path` and AST `node` that could not be derived) instead of a `TypeError` when a schema has a part with no derivation and no annotation. The new `ParserSchema.toParserResult` and `ParserSchema.fromSchemaResult` return it in a `Result`, for schemas that come from elsewhere. Code that caught a `TypeError` should catch `ParserSchemaError` instead; the messages are unchanged.

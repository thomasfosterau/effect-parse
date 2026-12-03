---
"@thomasfosterau/effect-parse": minor
---

`ParseError`, `ParserStream.BufferLimitError` and `ParserStream.ReadError` are now `Schema.TaggedError`s instead of `Data.TaggedError`s, so they can be encoded with `Schema.encodeSync(ParseError.ParseError)` and decoded on the other side of a worker or RPC boundary. The encoded `ParseError` carries its `position` and rendered `message`, and its `cause` as a `Schema.Defect`; the input is never encoded.

Migration:

- `error.input` is now `Input | undefined`: it is `undefined` on an error that was decoded. Errors from the runners always have it.
- `new ParseError(...)` no longer takes the `input` and `encoding`; build errors with `ParseError.fromFailure`, as the runners do.
- `cause` is an optional key: an error without a user cause has no `cause` property, rather than `cause: undefined`.
- `ParseError.LineColumn` is now also a schema; the `LineColumn` type is unchanged.
- Code that matched on `_tag`, used `Effect.catchTag`, `instanceof` or `ParseError.isParseError` keeps working unchanged.

Consumers that should check their error handling: effect-xml, effect-rdf, effect-wikimedia, effect-ical and effect-document.

---
"@thomasfosterau/effect-parse": minor
---

Values that may be absent are `Option`s in the public API, and options bags no longer accept `undefined` for a member.

Migration:

- `ParseError`: `cause` is `Option<E>` and `description` is `Option<string>`, and the `input` and `encoding` getters return `Option`s (`None` on a decoded error, and `encoding` for any input that is not encoded text). Read the cause with `Option.getOrUndefined(error.cause)`, `Option.match` or `error.cause.pipe(…)`; `ParseError.getCause` still works and now returns the field. A `cause` that is itself `undefined` (`Parser.fail(undefined)`) is now `Option.some(undefined)`, no longer indistinguishable from no cause. `new ParseError(…)` takes `cause` and `description` as `Option`s. The encoded form is unchanged: each is an optional key, absent for `None`. `ParseErrorJson`'s `cause` and `description` are `Option`s too.
- `Parser.name` (the `name` of every parser) is `Option<string>`: write `Option.getOrElse(p.name, () => "parser")` where you used `p.name ?? "parser"`. `Parser.make(step, name?)` and `Parser.named` still take a plain string.
- `Syntax.SyntaxNode`: `parent`, `field`, `error`, `nextSibling`, `previousSibling`, `nextNamedSibling`, `previousNamedSibling`, `child(i)`, `namedChild(i)`, `childByField(name)` and `childAt(offset)` return `Option`s, and so do `TreeCursor.field` and `Syntax.diff`. `node.parent?.childByField("key")?.text` becomes `node.parent.pipe(Option.flatMap((p) => p.childByField("key")), Option.map((n) => n.text))`.
- `TraceEvent` is a union on `_tag`: an `Exit` event always has `result` and `endOffset`, and an `Enter` event has neither. Check `event._tag === "Exit"` before reading them.
- Options bags (`Parser.ParseOptions`, `Parser.RunOptions`, `Parser.Range`'s `min` and `max`, `ParserStream.BufferOptions` and `ParseManyOptions`, `Syntax.ParseOptions`, `ParserSchema.Options` and `Grammar`, the `State` constructor's options and `verifyFastPath`'s and `fromSchema`'s) declare their members as `readonly x?: T`. The package compiles with `exactOptionalPropertyTypes`, and so should yours to see the difference: leave a member out rather than setting it to `undefined`.

`Failure` and `State`, which custom step functions read and write in the parsing hot loop, keep their plain `T | undefined` fields, as does `Parser.optional`, which still yields `A | undefined`.

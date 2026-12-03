---
"@thomasfosterau/effect-parse": minor
---

`ParserStream.MaxBufferSize` is a `Context.Reference` holding the default `maxBufferSize` of every stream runner (64 MiB unless provided), so an application sets its limit once with `Effect.provideService(ParserStream.MaxBufferSize, n)`; a `maxBufferSize` option still overrides it per call. The runners now run in spans (`ParserStream.parseMany`, `ParserStream.parseAll`, `ParserStream.parseResponse`), with the limit and input size as attributes. `Encoding.encode`, `Bits.take` and `Parser.tryMapUnknown` document when they throw and what to prefer.

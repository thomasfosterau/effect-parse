---
"@thomasfosterau/effect-parse": patch
---

Add `Parser.collectingTracer()`, a tracer that records a run's `Parser.trace` events and logs the indented trace through Effect's `Logger` (`Effect.logDebug`) afterwards, for programs that don't want `console.log` output from `Parser.consoleTracer`.

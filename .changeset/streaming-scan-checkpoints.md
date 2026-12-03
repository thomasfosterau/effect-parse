---
"@thomasfosterau/effect-parse": patch
---

Streaming parses resume scans where they ran out of input. `Token.takeWhile`, `takeTill`, `takeUntil` and `takeUntilAny`, their `Text` forms and `tillLineEnding` keep a checkpoint when a chunk ends inside them, in the interpreter and in the compiled builds, so a long value waiting for its delimiter is read once in all rather than once per chunk. `ParserStream.parseMany` now retries an unfinished value of bytes or array elements on every chunk, so a value of any size is emitted as soon as its last chunk arrives; string values over 64 KiB keep the back-off, since every retry copies the text.

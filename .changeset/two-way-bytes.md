---
"@thomasfosterau/effect-parse": minor
---

Add `BinaryCodec`, which describes a binary format once, to read and to write it: codecs for every `Binary` integer and float, `bytes`, `rest`, `utf8`, `literal`, `struct`, `tuple`, `array`, `lengthPrefixed`, `bits` and `transform`. `BinaryCodec.decoder` is the parser, `encode` and `encodeInto` write a value (one that doesn't fit its field is an `EncodeError`, never truncated), `size` gives its length, and `toSchema` a `Schema` from `Uint8Array`.

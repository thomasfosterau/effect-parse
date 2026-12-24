---
"@thomasfosterau/effect-parse": patch
---

`ParseError.ErrorKind` and `ParseError.ErrMode` are exported as schemas, and the `ErrorKind` and `ErrMode` types are derived from them, so the literal lists and the types cannot drift apart.

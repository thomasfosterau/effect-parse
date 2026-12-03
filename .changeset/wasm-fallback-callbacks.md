---
"@thomasfosterau/effect-parse": patch
---

Document that `Compiler.wasm` may run callbacks twice on input that succeeds, when the trace outgrows WebAssembly memory part-way through a scan and the JIT parses the input again.

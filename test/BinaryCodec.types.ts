/** Compile-time assertions for `BinaryCodec`, checked by `vp run check`, never executed. */
import { BinaryCodec as C } from "../src/index.js"

const Header = C.struct({ version: C.u8, id: C.beU64, flags: C.bits({ urgent: "bool", window: 7 }) })

export const header: C.BinaryCodec.Type<typeof Header> = {
  version: 1,
  id: 2n,
  flags: { urgent: true, window: 3 }
}

// @ts-expect-error: a 64-bit integer is a bigint
C.encode(Header, { ...header, id: 2 })
// @ts-expect-error: a bool field is a boolean
C.encode(Header, { ...header, flags: { urgent: 1, window: 3 } })
// @ts-expect-error: a missing field
C.encode(Header, { version: 1, id: 2n })
// @ts-expect-error: a length is a number; a bigint one needs a transform
C.lengthPrefixed(C.beU64, C.utf8)

export const pair: C.BinaryCodec<readonly [number, bigint]> = C.tuple(C.u8, C.beU64)

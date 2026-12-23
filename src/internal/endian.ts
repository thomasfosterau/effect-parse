const nativeLittle = /*#__PURE__*/ new Uint8Array(/*#__PURE__*/ new Uint16Array([1]).buffer)[0] === 1

/** Picks the big- or little-endian variant of a fixed-width format. */
export const byEndian =
  <A>(big: A, little: A) =>
  (endian: "big" | "little" | "native"): A =>
    endian === "big" ? big : endian === "little" ? little : nativeLittle ? little : big

export const outOfBounds = (index: number): never => {
  throw new RangeError(`Index out of bounds: ${index}`)
}

const missingKey = (key: PropertyKey): never => {
  throw new RangeError(`Missing key: ${String(key)}`)
}

export const at = <A>(self: ArrayLike<A>, index: number): A => {
  const value = self[index]
  if (value === undefined) return outOfBounds(index)
  return value
}

export const byteAt = (self: Uint8Array, index: number): number => {
  const value = self[index]
  if (value === undefined) return outOfBounds(index)
  return value
}

export const numberAt = (self: ArrayLike<number>, index: number): number => {
  const value = self[index]
  if (value === undefined) return outOfBounds(index)
  return value
}

export const recordAt = <A, K extends PropertyKey>(self: Readonly<Record<K, A>>, key: K): A => {
  const value = self[key]
  if (value === undefined) return missingKey(key)
  return value
}

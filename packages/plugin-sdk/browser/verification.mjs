const bindings = new WeakMap()

export function createVerifiedActionReference(id, available) {
  const reference = Object.freeze({})
  bindings.set(reference, { id, available })
  return reference
}

export function readVerifiedActionReference(reference) {
  return bindings.get(reference)
}

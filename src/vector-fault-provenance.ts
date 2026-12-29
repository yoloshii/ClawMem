/**
 * Which `vector-fault` entries of a degraded reply came from a REFUSED QUERY VECTOR (the embedding endpoint answered
 * with a malformed vector), as opposed to stored vectors (met by the search, or recorded by the vault's stored-vector
 * health verdict). Both carry the same public shape — `{ leg, reason: "vector-fault" }`, no count — so the mark is held
 * by object identity, outside the entry: it never reaches a serialized reply. A caller that rebuilds an entry carries
 * the mark with `carryRefusedMark`.
 */
const refused = new WeakSet<object>();

/** Mark an entry as a refused query vector's. Returns the same entry. */
export function markRefusedQuery<T extends object>(entry: T): T {
  refused.add(entry);
  return entry;
}

export function isRefusedQuery(entry: object): boolean {
  return refused.has(entry);
}

/** A rebuilt entry keeps the mark of the entry it was built from. Returns `to`. */
export function carryRefusedMark<T extends object>(from: object, to: T): T {
  if (refused.has(from)) refused.add(to);
  return to;
}

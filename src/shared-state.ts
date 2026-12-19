// Cross-module-instance shared state, host-free.
//
// The host loads the decisions plugin entry multiple times per run, and each
// load is a FRESH module instance with its own in-process state. State that
// one instance's hooks write (the judgment path records deploy verdicts, auth
// provenance, cache stats) and ANOTHER instance's rpc handlers read
// (status/describe) must be shared, or the reader sees an empty/stale copy -
// the live health-never-converges fault. Keying on `globalThis` via
// `Symbol.for` (a process-wide symbol registry) makes every instance in the
// realm resolve the key to the same object. Within one instance the semantics
// are unchanged: the caller gets the same mutable object it would have created
// locally, and mutates it in place.

/** Returns the process-wide singleton for `key`, creating it with `factory`
 * only on first use. Every module instance that calls `sharedState(key, ...)`
 * with the same key gets the identical object. Not a store for secrets beyond
 * what the module already kept in-process; it widens an existing cache's
 * visibility, it does not add persistence. */
export function sharedState<T>(key: string, factory: () => T): T {
  const sym = Symbol.for(`opencode.decisions.shared.${key}`)
  const g = globalThis as unknown as Record<symbol, T | undefined>
  if (g[sym] === undefined) g[sym] = factory()
  return g[sym] as T
}

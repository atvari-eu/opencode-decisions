import { describe, expect, test } from "bun:test"
import { sharedState } from "../src/shared-state"

// The host loads the decisions plugin entry multiple times per run; each load
// is a fresh module instance with its own in-process state. State one
// instance's hooks write and another's rpc handlers read must be shared, or
// the reader sees an empty copy (the live health-never-converges fault).
//
// Technique for "simulated module reload": a cache-bust dynamic import (a
// `?reload=N` query, passed via a variable specifier so the type-checker does
// not try to resolve it) makes Bun evaluate the module again, yielding a
// genuinely fresh module instance (the exported function object differs),
// while `globalThis`-keyed `sharedState` still resolves to the same
// process-wide singleton - exactly the cross-instance condition the host
// produces.

describe("sharedState cross-instance singletons", () => {
  test("same key resolves to one object; the factory runs once; keys are distinct", () => {
    let calls = 0
    const factory = (): { n: number } => {
      calls += 1
      return { n: calls }
    }
    const a = sharedState("ss.unit.a", factory)
    const b = sharedState("ss.unit.a", factory)
    expect(a).toBe(b)
    expect(calls).toBe(1) // the factory ran once, not per call
    expect(sharedState("ss.unit.b", factory)).not.toBe(a)
  })

  test("identity-stable across a simulated reload; instance A's verdict is visible to instance B", async () => {
    // Instance A records a verdict on the shared verdict cache.
    const mA = await import("../src/shared-state.ts")
    const verdictsA = mA.sharedState("deployVerdicts", () => new Map<string, { ok: boolean }>())
    verdictsA.set("fpLiveA", { ok: true })
    // The host loads a fresh instance (cache-bust re-import): a genuinely new
    // module, but the same process-wide singleton. The specifier is a variable
    // so the type-checker does not try to resolve the query-string path.
    const reloadSpecifier = "../src/shared-state.ts?reload=1"
    const mB = await import(reloadSpecifier)
    expect(mB.sharedState).not.toBe(mA.sharedState) // a fresh module instance, not a cached one
    const verdictsB = mB.sharedState("deployVerdicts", () => new Map<string, { ok: boolean }>()) as Map<
      string,
      { ok: boolean }
    >
    expect(verdictsB).toBe(verdictsA) // identity-stable: B resolves the very same map
    expect(verdictsB.get("fpLiveA")).toEqual({ ok: true }) // A's verdict is visible to B
  })

  test("index.ts's verdict cache, inflight, auth provenance, and cache stats are the shared singletons", async () => {
    // Loading the real plugin populates the shared state via sharedState(...).
    await import("../src/index.ts")
    const verdicts = sharedState<Map<string, unknown>>("deployVerdicts", () => new Map())
    const inflight = sharedState<Map<string, unknown>>("deployInflight", () => new Map())
    const stats = sharedState<{ hits: number; misses: number }>("judgmentCacheStats", () => ({ hits: 0, misses: 0 }))
    const auth = sharedState<{ auth: unknown }>("lastAuth", () => ({ auth: undefined }))
    expect(verdicts).toBeInstanceOf(Map)
    expect(inflight).toBeInstanceOf(Map)
    expect(stats).toBeInstanceOf(Object)
    expect(auth).toBeInstanceOf(Object)
    // A fresh index.ts instance resolves the SAME singletons (no private copies).
    const reloadIndex = "../src/index.ts?reloadB=1"
    await import(reloadIndex)
    expect(sharedState<Map<string, unknown>>("deployVerdicts", () => new Map())).toBe(verdicts)
    expect(sharedState<Map<string, unknown>>("deployInflight", () => new Map())).toBe(inflight)
    expect(sharedState<{ hits: number; misses: number }>("judgmentCacheStats", () => ({ hits: 0, misses: 0 }))).toBe(stats)
    expect(sharedState<{ auth: unknown }>("lastAuth", () => ({ auth: undefined }))).toBe(auth)
  })
})

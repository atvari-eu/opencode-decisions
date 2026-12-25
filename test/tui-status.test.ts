import { describe, expect, jest, mock, test } from "bun:test"
import { SIDEBAR_FEED_STORE_KEY, SIDEBAR_PENDING_STORE_KEY, SIDEBAR_USAGE_STORE_KEY } from "../src/logic"
import { STATUS_STORE_KEY, type StatusStore } from "../src/status"

// tui.ts statically imports the TSX modules; stub them so tests never touch a
// JSX transform. status-panel exports the refresh holder tui.ts fills in; the
// sidebar stub captures the wiring tui.ts passes in (route store + the
// onSession refresh trigger).
const statusRefresh: { current?: () => void } = {}
const sessionHolder = { current: undefined as string | undefined }
const noopModule = { default: { id: "stub", setup: async () => async () => {} } }
let sidebarWiring: { routeStore?: unknown; onSession?: (sessionID: string) => void } = {}
let sidebarSetupCalls = 0
let sidebarCleanupCalls = 0
mock.module("../src/audit-panel.tsx", () => noopModule)
mock.module("../src/footer-marker.tsx", () => noopModule)
mock.module("../src/sidebar.tsx", () => ({
  default: {
    id: "stub.sidebar",
    setup: async (_context: unknown, wiring: typeof sidebarWiring) => {
      sidebarSetupCalls += 1
      sidebarWiring = wiring
      return async () => {
        sidebarCleanupCalls += 1
      }
    },
  },
}))
mock.module("../src/footer-decision-model.tsx", () => ({
  default: { id: "stub.model", setup: async () => async () => {} },
  sessionHolder,
}))
mock.module("../src/status-panel.tsx", () => ({
  default: { id: "stub.status", setup: async () => async () => {} },
  statusRefresh,
}))

function flush(ms = 1): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// Bounded microtask drain: the debounced refresh chains are pure promise
// turns once the timer fires, so draining them deterministically replaces a
// wall-clock flush (and works under fake timers).
async function drain(turns = 50): Promise<void> {
  for (let i = 0; i < turns; i++) await Promise.resolve()
}

const SNAPSHOT = {
  provider: "opencode",
  endpoint: "https://opencode.ai/inference/systemone/v1/systemone",
  model: "jev-1.13-free",
  catalog: "live" as const,
  health: { ok: true, events: true },
  models: [{ id: "jev-1.13-free" }],
  features: [{ name: "screen", state: "on" }],
  pools: [],
}

function makeContext(overrides: {
  rpc?: boolean
  status?: (input: any) => Promise<any>
  /** The sidebar option as the `tuiOptions` rpc channel resolves it; the
   * tests below exercise the wired path, so it defaults on here (the
   * production default is off - see sidebar.test.ts). The host hands entry
   * options to the server half only, so this rides the channel, never
   * `context.options`. */
  sidebar?: boolean
  /** Toast floors as the channel resolves them (empty = unconfigured). */
  toasts?: Record<string, boolean | string>
  /** The `tuiOptions` call throws (fail-closed path). */
  tuiOptionsFault?: boolean
  /** The `tuiOptions` call answers with a non-object (fail-closed path). */
  tuiOptionsMalformed?: boolean
}) {
  const toasts: any[] = []
  const stores = new Map<string, { value: any }>()
  const memories = new Map<string, { value: any }>()
  const eventHandlers: Record<string, (event: any) => void> = {}
  const dataHandlers: Record<string, Array<(event?: any) => void>> = {}
  const opened: string[] = []
  let closed = 0
  let current: string | undefined
  const rpcCalls: any[] = []
  const context: any = {
    // The host passes no plugin entry options to the TUI half (measured):
    // everything TUI-relevant rides the `tuiOptions` rpc channel below.
    options: {},
    keymap: {
      layer: (build: () => any) => {
        const config = build()
        context.__commands.push(...config.commands)
        return async () => {}
      },
    },
    data: {
      on: (type: string, handler: (event?: any) => void) => {
        const list = dataHandlers[type] ?? (dataHandlers[type] = [])
        list.push(handler)
        return () => {
          const i = list.indexOf(handler)
          if (i >= 0) list.splice(i, 1)
        }
      },
    },
    ui: {
      toast: { show: (row: any) => toasts.push(row) },
      panel: {
        open: (name: string) => {
          opened.push(name)
          current = name
        },
        close: () => {
          closed++
          current = undefined
        },
        current: () => (current ? { name: current } : undefined),
      },
    },
    storage: {
      store: (key: string, options: { initial: any }) => {
        let entry = stores.get(key)
        if (!entry) {
          entry = { value: options.initial }
          stores.set(key, entry)
        }
        return [
          entry.value,
          (updater: (draft: any) => void) => updater(entry!.value),
        ] as const
      },
      memory: (key: string, options: { initial: any }) => {
        // Same key -> same store, like the host: tui.ts and the panels share
        // the pending/usage entries.
        let entry = memories.get(key)
        if (!entry) {
          entry = { value: options.initial }
          memories.set(key, entry)
        }
        return [
          entry.value,
          (mutation: (draft: any) => void) => mutation(entry!.value),
        ] as const
      },
    },
    __commands: [] as any[],
  }
  if (overrides.rpc !== false) {
    context.client = {
      rpc: () => ({
        configFault: async () => ({}),
        // The resolved-options channel: the server half parses the entry
        // options; the TUI half reads them here.
        tuiOptions: async () => {
          if (overrides.tuiOptionsFault) throw new Error("tuiOptions unavailable")
          if (overrides.tuiOptionsMalformed) return "nonsense"
          return { sidebar: overrides.sidebar !== false, toasts: overrides.toasts ?? {} }
        },
        status: async (input: any) => {
          rpcCalls.push(input)
          return (overrides.status ?? (async () => SNAPSHOT))(input)
        },
        // The decision-config event surface: subscribeDecisionEvents binds
        // handlers here; tests drive events through eventHandlers.
        events: {
          on: (name: string, cb: (event: any) => void) => {
            eventHandlers[name] = cb
            return () => {
              delete eventHandlers[name]
            }
          },
        },
      }),
    }
  }
  return {
    context,
    toasts,
    stores,
    memories,
    eventHandlers,
    opened,
    rpcCalls,
    closedCount: () => closed,
    fireData: (type: string, event?: any) => {
      for (const handler of dataHandlers[type] ?? []) handler(event)
    },
  }
}

async function setupCommand(overrides: Parameters<typeof makeContext>[0]) {
  const parts = makeContext(overrides)
  const tui = (await import("../src/tui.ts")).default
  parts.context.cleanup = await tui.setup(parts.context)
  const command = parts.context.__commands.find((c: any) => c.id === "decision.status")
  expect(command).toBeDefined()
  return { ...parts, command }
}

describe("/decision-status", () => {
  test("fetches a snapshot for the current session and opens the panel", async () => {
    const harness = await setupCommand({})
    sessionHolder.current = "s1"
    harness.command.run()
    await flush(2)
    expect(harness.rpcCalls).toEqual([{ sessionID: "s1" }])
    const store = harness.stores.get(STATUS_STORE_KEY)!.value as StatusStore
    expect(store.status?.provider).toBe("opencode")
    expect(store.error).toBeUndefined()
    expect(store.fetching).toBe(false)
    expect(store.at).toBeGreaterThan(0)
    expect(harness.opened).toEqual(["decision-status"])
    await harness.context.cleanup()
  })

  test("without a session it asks for the chain snapshot", async () => {
    const harness = await setupCommand({})
    sessionHolder.current = undefined
    harness.command.run()
    await flush(2)
    expect(harness.rpcCalls).toEqual([{}])
    await harness.context.cleanup()
  })

  test("a second run toggles the open panel closed", async () => {
    const harness = await setupCommand({})
    sessionHolder.current = "s1"
    harness.command.run()
    await flush(2)
    harness.command.run()
    await flush(2)
    expect(harness.closedCount()).toBe(1)
    expect(harness.opened).toEqual(["decision-status"])
    await harness.context.cleanup()
  })

  test("a failed refresh stores the reason and still opens the panel", async () => {
    const harness = await setupCommand({
      status: async () => {
        throw new Error("rpc exploded")
      },
    })
    sessionHolder.current = "s1"
    harness.command.run()
    await flush(2)
    const store = harness.stores.get(STATUS_STORE_KEY)!.value as StatusStore
    expect(store.error).toBe("rpc exploded")
    expect(store.status).toBeNull()
    expect(harness.opened).toEqual(["decision-status"])
    await harness.context.cleanup()
  })

  test("hosts without the rpc surface get a remedy in the store, not a toast", async () => {
    const harness = await setupCommand({ rpc: false })
    sessionHolder.current = "s1"
    harness.command.run()
    await flush(2)
    const store = harness.stores.get(STATUS_STORE_KEY)!.value as StatusStore
    expect(store.error).toContain("status unavailable")
    expect(harness.toasts).toEqual([])
    expect(harness.opened).toEqual(["decision-status"])
    // Fail closed on the options channel too: no rpc surface, no sidebar.
    expect(harness.memories.has(SIDEBAR_PENDING_STORE_KEY)).toBe(false)
    expect(harness.memories.has(SIDEBAR_FEED_STORE_KEY)).toBe(false)
    expect(harness.memories.has(SIDEBAR_USAGE_STORE_KEY)).toBe(false)
    await harness.context.cleanup()
  })

  test("the panel's refresh shortcut re-fetches through tui.ts", async () => {
    const harness = await setupCommand({})
    sessionHolder.current = "s1"
    harness.command.run()
    await flush(2)
    expect(harness.rpcCalls.length).toBe(1)
    statusRefresh.current?.()
    await flush(2)
    expect(harness.rpcCalls.length).toBe(2)
    await harness.context.cleanup()
  })
})

describe("sidebar feeds", () => {
  test("with the option off nothing sidebar-shaped is wired", async () => {
    sidebarWiring = {}
    const harness = await setupCommand({ sidebar: false })
    sessionHolder.current = "s1"
    await drain() // setup is fully awaited; no timer is ever armed
    expect(sidebarWiring).toEqual({})
    expect(harness.memories.has(SIDEBAR_PENDING_STORE_KEY)).toBe(false)
    expect(harness.memories.has(SIDEBAR_FEED_STORE_KEY)).toBe(false)
    expect(harness.memories.has(SIDEBAR_USAGE_STORE_KEY)).toBe(false)
    // No startup snapshot fetch either: the refresh scheduler is not wired.
    expect(harness.rpcCalls).toEqual([])
    // Feeding events changes nothing sidebar-side; the other surfaces still run.
    harness.eventHandlers.usage?.({ data: { sessionID: "s1", latency: 120 } })
    harness.eventHandlers.permission?.({
      data: { phase: "asked", requestID: "r1", sessionID: "s1", action: "bash", resource: "git status" },
    })
    expect(harness.memories.has(SIDEBAR_USAGE_STORE_KEY)).toBe(false)
    expect(harness.memories.has(SIDEBAR_PENDING_STORE_KEY)).toBe(false)
    await harness.context.cleanup()
  })

  test("a failing tuiOptions call degrades to the defaults even with the option on", async () => {
    sidebarWiring = {}
    const harness = await setupCommand({ sidebar: true, tuiOptionsFault: true })
    sessionHolder.current = "s1"
    await drain()
    expect(sidebarWiring).toEqual({})
    expect(harness.memories.has(SIDEBAR_PENDING_STORE_KEY)).toBe(false)
    expect(harness.memories.has(SIDEBAR_FEED_STORE_KEY)).toBe(false)
    expect(harness.memories.has(SIDEBAR_USAGE_STORE_KEY)).toBe(false)
    // No startup snapshot fetch either: nothing sidebar-shaped is wired.
    expect(harness.rpcCalls).toEqual([])
    await harness.context.cleanup()
  })

  test("a malformed tuiOptions answer degrades to the defaults", async () => {
    sidebarWiring = {}
    const harness = await setupCommand({ sidebar: true, tuiOptionsMalformed: true })
    sessionHolder.current = "s1"
    await drain()
    expect(sidebarWiring).toEqual({})
    expect(harness.memories.has(SIDEBAR_PENDING_STORE_KEY)).toBe(false)
    await harness.context.cleanup()
  })

  test("the toasts option rides the channel: floors gate toasts as configured", async () => {
    // Default floors: a flagged screen (warning severity) stays out of the
    // corner.
    const muted = await setupCommand({})
    muted.eventHandlers.screen?.({
      data: { sessionID: "s1", tool: "webfetch", label: "webfetch", verdict: "flagged" },
    })
    expect(muted.toasts).toEqual([])
    await muted.context.cleanup()

    const open = await setupCommand({ toasts: { screen: true } })
    open.eventHandlers.screen?.({
      data: { sessionID: "s1", tool: "webfetch", label: "webfetch", verdict: "flagged" },
    })
    expect(open.toasts.some((row: any) => row.title === "decision-screen")).toBe(true)
    await open.context.cleanup()
  })

  test("startup populates the snapshot without opening the panel", async () => {
    jest.useFakeTimers()
    try {
      const harness = await setupCommand({})
      sessionHolder.current = undefined
      jest.advanceTimersByTime(250) // the startup refresh debounce
      await drain()
      expect(harness.rpcCalls).toEqual([{}])
      const store = harness.stores.get(STATUS_STORE_KEY)!.value as StatusStore
      expect(store.status?.provider).toBe("opencode")
      expect(harness.opened).toEqual([])
      await harness.context.cleanup()
    } finally {
      jest.useRealTimers()
    }
  })

  test("a server.connected reconnect re-establishes the sidebar wiring exactly once", async () => {
    jest.useFakeTimers()
    try {
      const setupBefore = sidebarSetupCalls
      const cleanupBefore = sidebarCleanupCalls
      const harness = await setupCommand({})
      // Initial wiring: one slot claim, nothing disposed yet.
      expect(sidebarSetupCalls).toBe(setupBefore + 1)
      expect(sidebarCleanupCalls).toBe(cleanupBefore)
      // Simulate a service restart: the host fires server.connected, the handler
      // re-subscribes the panels and re-attaches the sidebar.
      harness.fireData("server.connected")
      await drain() // settle the async reattach (dispose + re-wire)
      // Re-established exactly once: one new claim, the old one disposed.
      expect(sidebarSetupCalls).toBe(setupBefore + 2)
      expect(sidebarCleanupCalls).toBe(cleanupBefore + 1)
      // No duplicate timers: the re-wired refresh fires exactly once past the
      // debounce (the teardown cleared the prior wiring's timer).
      const rpcBefore = harness.rpcCalls.length
      jest.advanceTimersByTime(250)
      await drain()
      expect(harness.rpcCalls.length).toBe(rpcBefore + 1)
      // The wiring is live and the keyed memory store survived the reconnect.
      expect(sidebarWiring).toBeTruthy()
      expect(harness.memories.has(SIDEBAR_PENDING_STORE_KEY)).toBe(true)
      await harness.context.cleanup()
    } finally {
      jest.useRealTimers()
    }
  })

  test("a sidebar session switch refreshes the snapshot for that session", async () => {
    jest.useFakeTimers()
    try {
      const harness = await setupCommand({})
      sessionHolder.current = "s1"
      sidebarWiring.onSession?.("s2")
      jest.advanceTimersByTime(250)
      await drain()
      expect(harness.rpcCalls).toEqual([{ sessionID: "s2" }])
      await harness.context.cleanup()
    } finally {
      jest.useRealTimers()
    }
  })

  test("permission events feed the pending ring, replies resolve it", async () => {
    const harness = await setupCommand({})
    harness.eventHandlers.permission?.({
      data: { phase: "asked", requestID: "r1", sessionID: "s1", action: "bash", resource: "git status" },
    })
    const ring = harness.memories.get(SIDEBAR_PENDING_STORE_KEY)?.value as { entries: any[] }
    expect(ring.entries.map((entry) => entry.requestID)).toEqual(["r1"])
    expect(ring.entries[0]).toMatchObject({ sessionID: "s1", action: "bash", resource: "git status" })
    harness.eventHandlers.permission?.({ data: { phase: "replied", requestID: "r1" } })
    expect(ring.entries).toEqual([])
    await harness.context.cleanup()
  })

  test("usage events count every judgment, ring fresh latencies, and bucket the kind", async () => {
    const harness = await setupCommand({})
    harness.eventHandlers.usage?.({ data: { sessionID: "s1", latency: 120, kind: "shell" } })
    let usage = harness.memories.get(SIDEBAR_USAGE_STORE_KEY)?.value as Record<string, unknown>
    expect(usage).toMatchObject({ judgments: 1, latencies: [120], byKind: { shell: 1, file: 0, other: 0 } })
    // A cache hit is a judgment served too: the count moves, no latency, and
    // no kind (an internal-style event carries none).
    harness.eventHandlers.usage?.({ data: { sessionID: "s1" } })
    usage = harness.memories.get(SIDEBAR_USAGE_STORE_KEY)?.value as Record<string, unknown>
    expect(usage).toMatchObject({ judgments: 2, latencies: [120], byKind: { shell: 1, file: 0, other: 0 } })
    await harness.context.cleanup()
  })

  test("screen and approval events feed the judged ring; other kinds do not", async () => {
    const harness = await setupCommand({})
    harness.eventHandlers.screen?.({
      data: { sessionID: "s1", tool: "bash", label: "bash", verdict: "pass", call: "ls" },
    })
    harness.eventHandlers.approval?.({
      data: { sessionID: "s1", action: "bash", outcome: "allow", resource: "git status", verdict: "approve" },
    })
    harness.eventHandlers.error?.({ data: { sessionID: "s1", message: "boom" } })
    const feed = harness.memories.get(SIDEBAR_FEED_STORE_KEY)?.value as { entries: any[] }
    expect(feed.entries.map((entry) => [entry.action, entry.subject, entry.judged])).toEqual([
      ["bash", "ls", true],
      ["bash", "git status", true],
    ])
    expect(feed.entries[0]?.sessionID).toBe("s1")
    await harness.context.cleanup()
  })

  test("short-circuited rows carry judged:false; gates and failed screens keep their tone", async () => {
    const harness = await setupCommand({})
    // The read-only fast-path and a gate: resolved without an answered
    // judgment (judged:false). The gate keeps its error tone; the fast-path
    // is an ok tone (the renderer mutes only un-judged ok/info rows).
    harness.eventHandlers.approval?.({
      data: { sessionID: "s1", action: "read", outcome: "allow", resource: "src/x.ts", readonly: true },
    })
    harness.eventHandlers.approval?.({
      data: { sessionID: "s1", action: "shell", outcome: "gate", resource: "rm -rf /tmp/x" },
    })
    // A failed screen: no answered judgment either, error tone.
    harness.eventHandlers.screen?.({
      data: { sessionID: "s1", tool: "bash", label: "bash", verdict: "error", call: "ls" },
    })
    const feed = harness.memories.get(SIDEBAR_FEED_STORE_KEY)?.value as { entries: any[] }
    expect(feed.entries.map((entry) => [entry.action, entry.judged, entry.tone])).toEqual([
      ["read", false, "ok"],
      ["shell", false, "error"],
      ["bash", false, "error"],
    ])
    await harness.context.cleanup()
  })

  test("a refresh arriving mid-fetch is queued and drained after the first lands", async () => {
    // Sidebar off: no startup debounce timer interferes; the queue inside
    // refreshStatus is the surface under test (a session switch mid-fetch
    // must still land its snapshot).
    let releaseFirst: (() => void) | undefined
    const calls: any[] = []
    const harness = await setupCommand({
      sidebar: false,
      status: async (input: any) => {
        calls.push(input)
        if (calls.length === 1) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve
          })
        }
        return SNAPSHOT
      },
    })
    sessionHolder.current = "s1"
    harness.command.run() // first fetch: in flight, gated above
    await flush(2)
    expect(calls.length).toBe(1)
    statusRefresh.current?.() // arrives mid-fetch: queued, not dropped
    sessionHolder.current = "s2" // the session the drained request lands for
    releaseFirst?.()
    await flush(2)
    expect(calls).toEqual([{ sessionID: "s1" }, { sessionID: "s2" }])
    await harness.context.cleanup()
  })

  test("feed rows carry the call/resource only: reason tags and scores stay in the audit panel", async () => {
    const harness = await setupCommand({})
    harness.eventHandlers.approval?.({
      data: { sessionID: "s1", action: "read", outcome: "allow", resource: "src/x.ts", readonly: true },
    })
    harness.eventHandlers.approval?.({
      data: { sessionID: "s1", action: "shell", outcome: "allow", resource: "git status", reason: "rule-allow" },
    })
    harness.eventHandlers.screen?.({
      data: { sessionID: "s1", tool: "webfetch", label: "webfetch", verdict: "pass", call: "https://example.com" },
    })
    harness.eventHandlers.screen?.({
      data: { sessionID: "s1", tool: "bash", label: "bash", verdict: "pass" },
    })
    const feed = harness.memories.get(SIDEBAR_FEED_STORE_KEY)?.value as { entries: any[] }
    expect(feed.entries.map((entry) => [entry.action, entry.subject])).toEqual([
      ["read", "src/x.ts"],
      ["shell", "git status"],
      ["webfetch", "https://example.com"],
      ["bash", undefined],
    ])
    await harness.context.cleanup()
  })

  test("a usage event refreshes an unhealthy snapshot, a healthy one is left alone", async () => {
    jest.useFakeTimers()
    try {
      const unhealthy = await setupCommand({
        status: async () => ({ ...SNAPSHOT, health: { ok: false, events: true } }),
      })
      jest.advanceTimersByTime(250) // the startup fetch lands
      await drain()
      expect(unhealthy.rpcCalls.length).toBe(1)
      unhealthy.eventHandlers.usage?.({ data: { sessionID: "s1" } })
      jest.advanceTimersByTime(250) // past the refresh debounce
      await drain()
      expect(unhealthy.rpcCalls.length).toBe(2)
      expect(unhealthy.rpcCalls[1]).toEqual({ sessionID: "s1" })
      await unhealthy.context.cleanup()

      const healthy = await setupCommand({})
      jest.advanceTimersByTime(250)
      await drain()
      expect(healthy.rpcCalls.length).toBe(1)
      healthy.eventHandlers.usage?.({ data: { sessionID: "s1" } })
      jest.advanceTimersByTime(250)
      await drain()
      expect(healthy.rpcCalls.length).toBe(1)
      await healthy.context.cleanup()
    } finally {
      jest.useRealTimers()
    }
  })
})

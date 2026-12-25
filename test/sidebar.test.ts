// Pure-helper tests for the decision sidebar's logic: the opt-in option parse
// (off by default), the pending-permission
// ring (cap + TTL + session scoping + scheduled expiry), the judged feed
// ring, the health-view snapshot guards, the usage accumulator with its
// per-kind counters, the latency stats, the pinned usage lines, the one-line
// call grammar, the kind classifier, and the section-collapse fold. All
// host-free; src/sidebar.tsx renders over these.
import { describe, expect, test } from "bun:test"
import {
  PENDING_PRUNE_GRACE_MS,
  SIDEBAR_FEED_CAP,
  SIDEBAR_FEED_ROWS,
  SIDEBAR_LATENCY_CAP,
  SIDEBAR_PENDING_CAP,
  SIDEBAR_PENDING_TTL_MS,
  createPendingRing,
  feedRingAdd,
  parseSidebarEnabled,
  pendingRingAdd,
  pendingRingNextPruneAt,
  pendingRingPrune,
  pendingRingRemove,
  sidebarCallLabel,
  sidebarFeedEntryOf,
  sidebarFeedRows,
  sidebarFeedRowTone,
  sidebarHealthView,
  sidebarIsCollapsed,
  sidebarKindOf,
  sidebarLatencyLabel,
  sidebarLatencyMedian,
  sidebarLatencyStats,
  sidebarToggleCollapse,
  sidebarUsageEmpty,
  sidebarUsageLines,
  usageAdd,
  usageKindAdd,
  type PendingRingDeps,
  type SidebarFeedEntry,
  type SidebarPendingEntry,
  type SidebarUsage,
} from "../src/logic"
import type { AuditEntry } from "../src/audit"

function pending(requestID: string, over: Partial<SidebarPendingEntry> = {}): SidebarPendingEntry {
  return { requestID, sessionID: "s1", action: "bash", resource: "git status", at: 1_000, ...over }
}

function feed(action: string, over: Partial<SidebarFeedEntry> = {}): SidebarFeedEntry {
  return { tone: "ok", action, judged: true, ...over }
}

describe("sidebar option", () => {
  test("is off by default: only true or { enabled: true } opts in", () => {
    expect(parseSidebarEnabled(undefined)).toBe(false)
    expect(parseSidebarEnabled(true)).toBe(true)
    expect(parseSidebarEnabled({ enabled: true })).toBe(true)
  })

  test("every other value stays off, including the object form's absent enabled", () => {
    expect(parseSidebarEnabled(false)).toBe(false)
    expect(parseSidebarEnabled({})).toBe(false)
    expect(parseSidebarEnabled({ enabled: false })).toBe(false)
    expect(parseSidebarEnabled({ enabled: "true" })).toBe(false)
    expect(parseSidebarEnabled({ mode: "on" })).toBe(false)
    expect(parseSidebarEnabled("true")).toBe(false)
    expect(parseSidebarEnabled(1)).toBe(false)
    expect(parseSidebarEnabled(null)).toBe(false)
    expect(parseSidebarEnabled([])).toBe(false)
  })
})

describe("pending ring", () => {
  test("adds entries newest-last and re-asks replace by requestID", () => {
    const first = pendingRingAdd([], pending("r1", { at: 1 }))
    const second = pendingRingAdd(first, pending("r2", { at: 2 }))
    expect(second.map((item) => item.requestID)).toEqual(["r1", "r2"])
    const replaced = pendingRingAdd(second, pending("r1", { at: 3, action: "edit" }))
    expect(replaced.map((item) => item.requestID)).toEqual(["r2", "r1"])
    expect(replaced[1]?.action).toBe("edit")
  })

  test("stays within the cap, dropping the oldest", () => {
    let entries: SidebarPendingEntry[] = []
    for (let i = 0; i < SIDEBAR_PENDING_CAP + 5; i++) {
      entries = pendingRingAdd(entries, pending(`r${i}`, { at: i }))
    }
    expect(entries.length).toBe(SIDEBAR_PENDING_CAP)
    expect(entries[0]?.requestID).toBe("r5")
    expect(entries[SIDEBAR_PENDING_CAP - 1]?.requestID).toBe(`r${SIDEBAR_PENDING_CAP + 4}`)
  })

  test("a missed reply expires by TTL, not by accumulation", () => {
    const entries = [pending("r1", { at: 0 }), pending("r2", { at: 100 })]
    const pruned = pendingRingPrune(entries, SIDEBAR_PENDING_TTL_MS)
    expect(pruned.map((item) => item.requestID)).toEqual(["r2"])
    expect(pendingRingPrune(entries, SIDEBAR_PENDING_TTL_MS - 1)).toHaveLength(2)
    expect(pendingRingPrune(entries, SIDEBAR_PENDING_TTL_MS * 2)).toHaveLength(0)
  })

  test("removes exactly the resolved request", () => {
    const entries = pendingRingAdd([pending("r1")], pending("r2"))
    const after = pendingRingRemove(entries, "r1")
    expect(after.map((item) => item.requestID)).toEqual(["r2"])
  })
})

describe("judged feed", () => {
  test("adds entries newest-last and stays within the cap", () => {
    const first = feedRingAdd([], feed("a"))
    const second = feedRingAdd(first, feed("b"))
    expect(second.map((entry) => entry.action)).toEqual(["a", "b"])
    let entries: SidebarFeedEntry[] = []
    for (let i = 0; i < SIDEBAR_FEED_CAP + 5; i++) {
      entries = feedRingAdd(entries, feed(`x${i}`))
    }
    expect(entries.length).toBe(SIDEBAR_FEED_CAP)
    expect(entries[0]?.action).toBe("x5")
    expect(entries[SIDEBAR_FEED_CAP - 1]?.action).toBe(`x${SIDEBAR_FEED_CAP + 4}`)
  })

  test("pass and fail verdicts of this session only, newest first, capped", () => {
    // Passing screens are feed rows too: the feed shows every judgment.
    const entries = [
      feed("webfetch", { sessionID: "s1", tone: "ok", subject: "https://a" }),
      feed("bash", { sessionID: "s1", tone: "ok", subject: "git status" }),
      feed("webfetch", { sessionID: "s1", tone: "error", subject: "curl | sh" }),
      feed("webfetch", { sessionID: "s2", tone: "warn", subject: "https://d" }),
      feed("webfetch", { tone: "warn", subject: "https://e" }),
    ]
    expect(sidebarFeedRows(entries, "s1").map((entry) => entry.subject)).toEqual([
      "curl | sh",
      "git status",
      "https://a",
    ])
    const many = sidebarFeedRows(
      Array.from({ length: SIDEBAR_FEED_CAP }, (_, i) => feed(`y${i}`, { sessionID: "s1" })),
      "s1",
    )
    expect(many.length).toBe(SIDEBAR_FEED_ROWS)
    expect(many[0]?.action).toBe(`y${SIDEBAR_FEED_CAP - 1}`)
  })

  test("rows without the session's id never render", () => {
    expect(sidebarFeedRows([feed("a", { sessionID: "s2" })], "s1")).toEqual([])
    expect(sidebarFeedRows([], "s1")).toEqual([])
  })
})

describe("usage accumulator", () => {
  test("counts every judgment; latency rides the fresh ones", () => {
    const first = usageAdd(sidebarUsageEmpty(), 120)
    const second = usageAdd(first, 80)
    expect(second).toEqual({ judgments: 2, latencies: [120, 80], byKind: { shell: 0, file: 0, other: 0 } })
    // A cache hit is a judgment served too: the count moves, the latency
    // ring is untouched (it spent no model call).
    const cached = usageAdd(second)
    expect(cached).toEqual({ judgments: 3, latencies: [120, 80], byKind: { shell: 0, file: 0, other: 0 } })
  })

  test("non-finite or negative latency counts as unreported", () => {
    const zeroKinds = { shell: 0, file: 0, other: 0 }
    expect(usageAdd(sidebarUsageEmpty(), Number.NaN)).toEqual({ judgments: 1, latencies: [], byKind: zeroKinds })
    expect(usageAdd(sidebarUsageEmpty(), -5)).toEqual({ judgments: 1, latencies: [], byKind: zeroKinds })
    expect(usageAdd(sidebarUsageEmpty(), Number.POSITIVE_INFINITY)).toEqual({
      judgments: 1,
      latencies: [],
      byKind: zeroKinds,
    })
  })

  test("the latency ring is bounded, newest last", () => {
    let usage = sidebarUsageEmpty()
    for (let i = 0; i < SIDEBAR_LATENCY_CAP + 5; i++) {
      usage = usageAdd(usage, i)
    }
    expect(usage.judgments).toBe(SIDEBAR_LATENCY_CAP + 5)
    expect(usage.latencies.length).toBe(SIDEBAR_LATENCY_CAP)
    expect(usage.latencies[0]).toBe(5)
    expect(usage.latencies[SIDEBAR_LATENCY_CAP - 1]).toBe(SIDEBAR_LATENCY_CAP + 4)
  })

  test("a stale older-shape store degrades instead of throwing", () => {
    // A store can carry an older shape (no latencies array, no byKind):
    // the accumulator must read it safely and reset the missing fields.
    const stale = { judgments: 4 } as never
    const next = usageAdd(stale, 50)
    expect(next).toEqual({ judgments: 5, latencies: [50], byKind: { shell: 0, file: 0, other: 0 } })
  })

  test("usageAdd carries the kind counters through untouched", () => {
    let usage = usageKindAdd(sidebarUsageEmpty(), "shell")
    usage = usageKindAdd(usage, "file")
    usage = usageKindAdd(usage, "shell")
    const next = usageAdd(usage, 90)
    expect(next.byKind).toEqual({ shell: 2, file: 1, other: 0 })
    expect(next.judgments).toBe(1)
  })

  test("usageKindAdd increments one counter and never mutates its input", () => {
    const start: SidebarUsage = { judgments: 7, latencies: [10], byKind: { shell: 1, file: 0, other: 2 } }
    const next = usageKindAdd(start, "file")
    expect(next).toEqual({ judgments: 7, latencies: [10], byKind: { shell: 1, file: 1, other: 2 } })
    expect(start.byKind).toEqual({ shell: 1, file: 0, other: 2 })
  })

  test("a stale store without byKind degrades to zeros instead of throwing", () => {
    const stale = { judgments: 3, latencies: [] } as never
    const next = usageKindAdd(stale, "other")
    expect(next).toEqual({ judgments: 3, latencies: [], byKind: { shell: 0, file: 0, other: 1 } })
  })
})

describe("usage kind classifier", () => {
  test("shell actions classify as shell (both names the gate accepts)", () => {
    expect(sidebarKindOf("shell")).toBe("shell")
    expect(sidebarKindOf("bash")).toBe("shell")
  })

  test("file tools classify as file", () => {
    for (const tool of ["read", "edit", "write", "multiedit", "glob", "grep"]) {
      expect(sidebarKindOf(tool)).toBe("file")
    }
  })

  test("everything else is other, unknown names included", () => {
    for (const tool of ["webfetch", "websearch", "task", "question", "permission", "todowrite", "nonsense"]) {
      expect(sidebarKindOf(tool)).toBe("other")
    }
  })

  test("case and surrounding whitespace do not move a classification", () => {
    expect(sidebarKindOf(" Bash ")).toBe("shell")
    expect(sidebarKindOf("READ")).toBe("file")
    expect(sidebarKindOf("")).toBe("other")
  })
})

describe("pinned usage lines", () => {
  test("nothing before the first judgment or counted call", () => {
    expect(sidebarUsageLines(undefined)).toEqual([])
    expect(sidebarUsageLines(sidebarUsageEmpty())).toEqual([])
  })

  test("line 1 is the total with the median and the newest fresh latency", () => {
    const withMedian: SidebarUsage = { judgments: 321, latencies: [300, 303, 306], byKind: { shell: 0, file: 0, other: 0 } }
    expect(sidebarUsageLines(withMedian)).toEqual(["321 judged · med 303ms · last 306ms"])
    const noMedian: SidebarUsage = { judgments: 2, latencies: [], byKind: { shell: 0, file: 0, other: 0 } }
    expect(sidebarUsageLines(noMedian)).toEqual(["2 judged"])
  })

  test("the last segment is the newest ring entry, not the median", () => {
    // [300, 100]: the median averages to 200, the newest fresh latency is 100.
    const skewed: SidebarUsage = { judgments: 5, latencies: [300, 100], byKind: { shell: 0, file: 0, other: 0 } }
    expect(sidebarUsageLines(skewed)).toEqual(["5 judged · med 200ms · last 100ms"])
  })

  test("invalid ring entries drop from both latency segments", () => {
    // A stale store can carry a negative entry: the median filters it, and
    // `last` must too (the newest VALID entry).
    const skewed: SidebarUsage = { judgments: 3, latencies: [100, -5], byKind: { shell: 0, file: 0, other: 0 } }
    expect(sidebarUsageLines(skewed)).toEqual(["3 judged · med 100ms · last 100ms"])
    const invalidOnly: SidebarUsage = { judgments: 1, latencies: [-5], byKind: { shell: 0, file: 0, other: 0 } }
    expect(sidebarUsageLines(invalidOnly)).toEqual(["1 judged"])
  })

  test("line 2 is the cumulative per-kind counts, zero counts out, in order", () => {
    const usage: SidebarUsage = { judgments: 76, latencies: [200], byKind: { shell: 42, file: 23, other: 11 } }
    expect(sidebarUsageLines(usage)).toEqual(["76 judged · med 200ms · last 200ms", "shell (42) file (23) other (11)"])
    const partial: SidebarUsage = { judgments: 3, latencies: [], byKind: { shell: 2, file: 0, other: 1 } }
    expect(sidebarUsageLines(partial)).toEqual(["3 judged", "shell (2) other (1)"])
  })

  test("line 2 appears only with calls beyond shell", () => {
    const shellOnly: SidebarUsage = { judgments: 4, latencies: [100], byKind: { shell: 3, file: 0, other: 0 } }
    expect(sidebarUsageLines(shellOnly)).toEqual(["4 judged · med 100ms · last 100ms"])
    const fileOnly: SidebarUsage = { judgments: 2, latencies: [], byKind: { shell: 0, file: 2, other: 0 } }
    expect(sidebarUsageLines(fileOnly)).toEqual(["2 judged", "file (2)"])
  })

  test("a stale store degrades to zeros instead of throwing", () => {
    const stale = { judgments: 1, latencies: [5] } as never
    expect(sidebarUsageLines(stale)).toEqual(["1 judged · med 5ms · last 5ms"])
  })
})

describe("one-line call grammar", () => {
  test("tool plus subject on one line; a bare action when there is no subject", () => {
    expect(sidebarCallLabel("shell", "echo hello")).toBe("shell: echo hello")
    expect(sidebarCallLabel("bash", "")).toBe("bash")
    expect(sidebarCallLabel("edit", undefined)).toBe("edit")
  })

  test("trims both inputs; a missing action leaves the subject alone", () => {
    expect(sidebarCallLabel(" shell ", " echo ")).toBe("shell: echo")
    expect(sidebarCallLabel("", "git status")).toBe("git status")
    expect(sidebarCallLabel("", "")).toBe("")
  })
})

describe("feed projection", () => {
  const auditEntry = (over: Partial<AuditEntry> & { kind: AuditEntry["kind"] }): AuditEntry => ({
    id: "1",
    at: 0,
    summary: "",
    tone: "ok",
    judged: false,
    ...over,
  })

  test("screen rows carry the tool plus the call, never the scores detail", () => {
    const entry = sidebarFeedEntryOf(
      auditEntry({
        kind: "screen",
        subject: "bash",
        call: "ls",
        detail: "Screened output of: ls · junk=0.01 injection=0.02 secret=0.00",
        tone: "ok",
        judged: true,
      }),
    )
    expect(entry).toEqual({ tone: "ok", action: "bash", subject: "ls", judged: true })
  })

  test("approval rows carry the action plus the bare resource; the tag suffix never rides", () => {
    const entry = sidebarFeedEntryOf(
      auditEntry({
        kind: "approval",
        subject: "shell",
        resource: "git status",
        detail: "git status · read-only fast-path (no judgment)",
        tone: "ok",
        judged: false,
      }),
    )
    expect(entry).toEqual({ tone: "ok", action: "shell", subject: "git status", judged: false })
  })

  test("a missing subject (screen without a call) is omitted, leaving the bare action", () => {
    const entry = sidebarFeedEntryOf(auditEntry({ kind: "screen", subject: "bash", judged: true }))
    expect(entry).toEqual({ tone: "ok", action: "bash", judged: true })
  })

  test("non-feed kinds project to undefined", () => {
    expect(sidebarFeedEntryOf(auditEntry({ kind: "error", subject: "call" }))).toBeUndefined()
    expect(sidebarFeedEntryOf(auditEntry({ kind: "config", subject: "config" }))).toBeUndefined()
  })

  test("an empty or whitespace action yields no feed row (no bare bullet)", () => {
    // The producer: an approval event whose action is an empty string (the
    // audit mapper lets "" through since typeof "" === "string"). Fail closed.
    expect(sidebarFeedEntryOf(auditEntry({ kind: "approval", subject: "", resource: "x" }))).toBeUndefined()
    expect(sidebarFeedEntryOf(auditEntry({ kind: "approval", subject: "   ", resource: "x" }))).toBeUndefined()
    expect(sidebarFeedEntryOf(auditEntry({ kind: "screen", subject: "", call: "ls" }))).toBeUndefined()
  })
})

describe("feed row mute rule", () => {
  test("a judged row always keeps its verdict tone (never muted)", () => {
    expect(sidebarFeedRowTone({ judged: true, tone: "ok" })).toBe("ok")
    expect(sidebarFeedRowTone({ judged: true, tone: "info" })).toBe("info")
    expect(sidebarFeedRowTone({ judged: true, tone: "warn" })).toBe("warn")
    expect(sidebarFeedRowTone({ judged: true, tone: "error" })).toBe("error")
  })

  test("a short-circuit mutes only the quiet ok/info tones", () => {
    // The read-only fast-path / rules / grants / nested / waiver allow-ask.
    expect(sidebarFeedRowTone({ judged: false, tone: "ok" })).toBeUndefined()
    expect(sidebarFeedRowTone({ judged: false, tone: "info" })).toBeUndefined()
    // Gates, judgment-fail fallbacks, and failed screens stay colored.
    expect(sidebarFeedRowTone({ judged: false, tone: "warn" })).toBe("warn")
    expect(sidebarFeedRowTone({ judged: false, tone: "error" })).toBe("error")
  })
})

describe("latency stats", () => {
  test("median: odd counts pick the middle, even counts the average of the two middles", () => {
    expect(sidebarLatencyMedian([300, 100, 200])).toBe(200)
    expect(sidebarLatencyMedian([100, 200, 300, 400])).toBe(250)
    expect(sidebarLatencyMedian([7])).toBe(7)
  })

  test("stats: the median and the newest entry come from one validity filter", () => {
    expect(sidebarLatencyStats([300, 100, 200])).toEqual({ median: 200, last: 200 })
    // `last` is the newest ring entry, not the median.
    expect(sidebarLatencyStats([300, 100])).toEqual({ median: 200, last: 100 })
    // Invalid entries drop from both.
    expect(sidebarLatencyStats([100, -5, Number.NaN])).toEqual({ median: 100, last: 100 })
    expect(sidebarLatencyStats([])).toEqual({})
    expect(sidebarLatencyStats([Number.NaN, -1])).toEqual({})
  })

  test("an empty or all-invalid ring yields undefined", () => {
    expect(sidebarLatencyMedian([])).toBeUndefined()
    expect(sidebarLatencyMedian([Number.NaN, -1, Number.POSITIVE_INFINITY])).toBeUndefined()
  })

  test("labels: ms below a second, seconds below a minute, minutes beyond", () => {
    expect(sidebarLatencyLabel(0)).toBe("0ms")
    expect(sidebarLatencyLabel(850)).toBe("850ms")
    expect(sidebarLatencyLabel(1_500)).toBe("1.5s")
    expect(sidebarLatencyLabel(59_400)).toBe("59.4s")
    expect(sidebarLatencyLabel(60_000)).toBe("1m 0s")
    expect(sidebarLatencyLabel(125_000)).toBe("2m 5s")
    expect(sidebarLatencyLabel(Number.NaN)).toBe("")
    expect(sidebarLatencyLabel(-1)).toBe("")
  })
})

describe("health view guards", () => {
  test("validates the health section of a well-formed snapshot", () => {
    const view = sidebarHealthView(
      { pick: "pinned/model", model: "chain/model", health: { ok: true, serving: "served/model", primaryChecked: false } },
      "pinned/model",
    )
    expect(view).toEqual({ effective: "pinned/model", ok: true, serving: "served/model", primaryChecked: false, fault: undefined })
  })

  test("a stale or partial snapshot yields null, never a throw", () => {
    // Persisted snapshots can survive a plugin hot reload under an older
    // shape; the sidebar omits the health rows instead of crashing the slot.
    expect(sidebarHealthView(null, "m")).toBeNull()
    expect(sidebarHealthView(undefined, "m")).toBeNull()
    expect(sidebarHealthView("not-an-object", "m")).toBeNull()
    expect(sidebarHealthView({ model: "m" }, "m")).toBeNull() // health absent
    expect(sidebarHealthView({ health: "broken" }, "m")).toBeNull() // health not an object
    expect(sidebarHealthView({ health: 42 }, "m")).toBeNull()
    // Non-string health fields degrade to safe defaults instead of throwing.
    const view = sidebarHealthView({ health: { ok: "yes", serving: 7, fault: {} } }, 42)
    expect(view).toEqual({ effective: "", ok: false, serving: "", primaryChecked: undefined, fault: undefined })
  })
})

describe("section collapse fold", () => {
  test("absent state and a false flag read as expanded", () => {
    expect(sidebarIsCollapsed(undefined)).toBe(false)
    expect(sidebarIsCollapsed({ collapsed: false })).toBe(false)
  })

  test("a true flag reads as collapsed", () => {
    expect(sidebarIsCollapsed({ collapsed: true })).toBe(true)
  })

  test("toggle flips the flag and never mutates its input", () => {
    const start = { collapsed: true }
    const after = sidebarToggleCollapse(start)
    // The input state is untouched (a fresh state is returned).
    expect(start).toEqual({ collapsed: true })
    expect(after).toEqual({ collapsed: false })
    expect(sidebarIsCollapsed(after)).toBe(false)
    // Toggling again restores it.
    expect(sidebarToggleCollapse(after)).toEqual({ collapsed: true })
  })

  test("toggle on undefined state collapses", () => {
    expect(sidebarToggleCollapse(undefined)).toEqual({ collapsed: true })
  })
})

describe("pending ring scheduled expiry", () => {
  test("nextPruneAt is the oldest live entry's expiry, undefined when none", () => {
    const entries = [pending("r1", { at: 100 }), pending("r2", { at: 50 })]
    expect(pendingRingNextPruneAt(entries, 150)).toBe(50 + SIDEBAR_PENDING_TTL_MS)
    expect(pendingRingNextPruneAt([], 150)).toBeUndefined()
    expect(pendingRingNextPruneAt([pending("r1", { at: 0 })], SIDEBAR_PENDING_TTL_MS + 1)).toBeUndefined()
  })

  interface FakeRing {
    ring: ReturnType<typeof createPendingRing>
    entries: () => SidebarPendingEntry[]
    timers: Array<{ at: number; fire: () => void; canceled: boolean }>
    advance: (ms: number) => void
    /** Fires every uncanceled timer whose time has come, in order. */
    tick: () => void
  }

  function fakeRing(start = 1_000): FakeRing {
    let clock = start
    let entries: SidebarPendingEntry[] = []
    const timers: Array<{ at: number; fire: () => void; canceled: boolean }> = []
    const deps: PendingRingDeps = {
      read: () => entries,
      write: (next) => {
        entries = next
      },
      now: () => clock,
      schedule: (delayMs, fire) => {
        const timer = { at: clock + delayMs, fire, canceled: false }
        timers.push(timer)
        return timer
      },
      clear: (handle) => {
        if (handle && typeof handle === "object") (handle as { canceled: boolean }).canceled = true
      },
    }
    return {
      ring: createPendingRing(deps),
      entries: () => entries,
      timers,
      advance: (ms) => {
        clock += ms
      },
      tick: () => {
        for (const timer of timers) {
          if (timer.canceled || clock < timer.at) continue
          timer.canceled = true
          timer.fire()
        }
      },
    }
  }

  test("an add schedules the prune for the oldest entry's expiry", () => {
    const f = fakeRing(1_000)
    f.ring.add(pending("r1", { at: 1_000 }))
    expect(f.timers).toHaveLength(1)
    expect(f.timers[0]?.at).toBe(1_000 + SIDEBAR_PENDING_TTL_MS + PENDING_PRUNE_GRACE_MS)
    expect(f.timers[0]?.canceled).toBe(false)
  })

  test("a missed reply clears on schedule with no further feed event", () => {
    const f = fakeRing(1_000)
    f.ring.add(pending("r1", { at: 1_000 }))
    // Before expiry the entry is live and the timer has not fired.
    f.advance(SIDEBAR_PENDING_TTL_MS - 10)
    f.tick()
    expect(f.entries().map((item) => item.requestID)).toEqual(["r1"])
    // Past expiry the scheduled prune removes it; the ring is empty and no
    // new timer is scheduled.
    f.advance(40)
    f.tick()
    expect(f.entries()).toEqual([])
    expect(f.timers.filter((timer) => !timer.canceled)).toHaveLength(0)
  })

  test("writes reschedule: the next timer covers the oldest remaining entry", () => {
    const f = fakeRing(1_000)
    f.ring.add(pending("r1", { at: 1_000 }))
    f.ring.add(pending("r2", { at: 2_000 }))
    // Two adds, one live timer: the latest covers the oldest live entry.
    expect(f.timers.filter((timer) => !timer.canceled)).toHaveLength(1)
    expect(f.timers.at(-1)?.at).toBe(1_000 + SIDEBAR_PENDING_TTL_MS + PENDING_PRUNE_GRACE_MS)
    // A replied write that empties the ring cancels the pending timer.
    f.ring.remove("r1")
    f.ring.remove("r2")
    expect(f.entries()).toEqual([])
    expect(f.timers.at(-1)?.canceled).toBe(true)
  })

  test("after the first prune fires, a later entry gets its own timer", () => {
    const f = fakeRing(0)
    f.ring.add(pending("r1", { at: 0 }))
    f.ring.add(pending("r2", { at: 500 }))
    // Fire at r1's expiry: r1 drops, r2 (still live) reschedules.
    f.advance(SIDEBAR_PENDING_TTL_MS + PENDING_PRUNE_GRACE_MS)
    f.tick()
    expect(f.entries().map((item) => item.requestID)).toEqual(["r2"])
    const last = f.timers.at(-1)
    expect(last?.canceled).toBe(false)
    expect(last?.at).toBe(500 + SIDEBAR_PENDING_TTL_MS + PENDING_PRUNE_GRACE_MS)
  })

  test("dispose cancels a pending timer", () => {
    const f = fakeRing(1_000)
    f.ring.add(pending("r1", { at: 1_000 }))
    expect(f.timers.at(-1)?.canceled).toBe(false)
    f.ring.dispose()
    expect(f.timers.at(-1)?.canceled).toBe(true)
  })

  test("the cap still bounds the ring through factory writes", () => {
    const f = fakeRing(0)
    for (let i = 0; i < SIDEBAR_PENDING_CAP + 5; i++) {
      f.ring.add(pending(`r${i}`, { at: i }))
    }
    expect(f.entries()).toHaveLength(SIDEBAR_PENDING_CAP)
    expect(f.entries()[0]?.requestID).toBe("r5")
  })
})